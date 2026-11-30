import { DurableObject } from "cloudflare:workers";
import type { Bindings } from "../../env";

// The bucket stores small objects (<32kb, typically Graffiti objects)
// in SQL storage for fast retrieval. Larger objects are stored in R2.
export const SMALL_VALUE_LIMIT = 32 * 1024;
const MAX_VALUE_SIZE = 25 * 1024 * 1024 + 29; // version, nonce, GCM tag
export const EXPORT_PAGE_SIZE = 100;

// NULL value means the bytes live in R2. Even an empty SQLite value is non-NULL.
type Entry = { value: ArrayBuffer | null; etag: string | null };
type BatchEntry = Entry & { key: string };

function notFound() {
  return new Response("Value not found", { status: 404 });
}

async function etagFor(value: Uint8Array) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Parse Etags for GET
function parseIfNoneMatch(header: string | undefined) {
  if (!header) return undefined;
  let remaining = header.trim();
  if (remaining === "*") return "*";
  const tags: string[] = [];
  while (remaining) {
    // Consume one complete quoted tag per RFC 9110
    // https://www.rfc-editor.org/rfc/rfc9110.html#section-8.8.3
    const item = /^(?:W\/)?"([\x21\x23-\x7e\x80-\xff]*)"[\t ]*(?:,|$)/.exec(remaining);
    if (!item) return undefined;
    tags.push(item[1]);
    remaining = remaining.slice(item[0].length).trim();
  }
  return tags.length ? tags : undefined;
}

function valueHeaders(etag: string) {
  return {
    ETag: etag,
    // Values are immutable. Clients explicitly revalidate availability when
    // verifying objects/tombstones or performing a refresh.
    "Cache-Control": "private, max-age=31536000, must-revalidate",
  };
}

export class StorageBucketDO extends DurableObject<Bindings> {
  protected sql: SqlStorage;
  protected writes: Promise<void> = Promise.resolve();
  protected bucketId: string;
  protected deleted: boolean;

  constructor(
    state: DurableObjectState,
    env: Bindings,
  ) {
    super(state, env);
    this.bucketId = state.id.name!;
    this.sql = state.storage.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS bucket_items_v1 (key TEXT PRIMARY KEY, value BLOB, etag TEXT, wrapped TEXT NOT NULL, CHECK ((value IS NULL) = (etag IS NULL))) WITHOUT ROWID",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS bucket_owner_v1 (id INTEGER PRIMARY KEY CHECK(id = 1), fingerprint TEXT NOT NULL)");
    // Keep the deletion marker in the bucket itself. A worker may have cached
    // its old database row, but it must not be able to write into it again.
    this.sql.exec("CREATE TABLE IF NOT EXISTS deleted_bucket (id INTEGER PRIMARY KEY)");
    this.deleted = this.sql.exec("SELECT 1 FROM deleted_bucket").toArray().length > 0;
  }

  private entry(key: string) {
    return this.sql
      .exec<Entry>("SELECT value, etag FROM bucket_items_v1 WHERE key = ?", key)
      .toArray()[0];
  }

  // This helps keep puts and deletes in order, so if a put and delete are
  // concurrently modifying the same index, we don't get into a situation
  // with missing R2 bytes. This isn't used on reads, which can observe
  // either side of an active write.
  protected async write<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.writes;
    let release!: () => void;
    this.writes = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await action();
    } finally {
      release();
    }
  }

  async getValue(key: string, ifNoneMatch?: string) {
    if (this.deleted) return new Response("Bucket not found", { status: 404 });
    const condition = parseIfNoneMatch(ifNoneMatch);

    // Look in SQLite first
    const entry = this.entry(key);
    if (entry && entry.value !== null) {
      const etag = entry.etag!;
      const headers = valueHeaders(`"${etag}"`);
      return condition === "*" || condition?.includes(etag)
        ? new Response(null, { status: 304, headers })
        : new Response(entry.value, { headers });
    }

    // Otherwise look in R2 storage
    if (!entry) return notFound();
    const result = await this.env.STORAGE.get(`${this.bucketId}/${key}`, {
      onlyIf: condition
        ? new Headers({ "If-None-Match": ifNoneMatch! })
        : undefined,
    });
    if (!result) return notFound();
    const headers = valueHeaders(result.httpEtag);
    if (!("body" in result)) return new Response(null, { status: 304, headers });
    return new Response(result.body, { headers });
  }

  async getValues(keys: string[], maxValueBytes: number) {
    if (this.deleted) return keys.map(() => ({ status: 404 as const }));
    // One SQLite statement for all keys in this bucket. The route bounds both
    // the number of keys and the maximum bytes returned by this request.
    const placeholders = keys.map(() => "?").join(", ");
    const rows = this.sql
      .exec<BatchEntry>(
        `SELECT key, value, etag FROM bucket_items_v1 WHERE key IN (${placeholders})`,
        ...keys,
      )
      .toArray();
    const entries = new Map(rows.map((row) => [row.key, row]));

    return Promise.all(keys.map(async (key) => {
      const entry = entries.get(key);
      if (!entry) return { status: 404 as const };
      if (entry.value !== null) {
        const value = new Uint8Array(entry.value);
        return value.byteLength > maxValueBytes
          ? { status: 413 as const }
          : { status: 200 as const, value, etag: entry.etag! };
      }

      const object = await this.env.STORAGE.get(`${this.bucketId}/${key}`);
      if (!object) return { status: 404 as const };
      if (object.size > maxValueBytes) {
        await object.body.cancel();
        return { status: 413 as const };
      }
      return {
        status: 200 as const,
        value: new Uint8Array(await object.arrayBuffer()),
        etag: object.etag,
      };
    }));
  }

  async putValue(key: string, request: Request) {
    return this.write(() => this.put(key, request));
  }

  private async putLarge(
    key: string,
    bucketKey: string,
    value: ReadableStream<Uint8Array> | Uint8Array,
    wrapped: string,
    length?: number,
  ) {
    // Reserve a new key before uploading, but leave existing small bytes in
    // place so GET can still return them while R2 receives the new value.
    // Reserving a new key confirms the database is not full yet.
    const inserted = this.sql.exec(
      "INSERT OR IGNORE INTO bucket_items_v1 (key, value, etag, wrapped) VALUES (?, NULL, NULL, ?)",
      key, wrapped,
    ).rowsWritten > 0;
    try {
      // R2 receives only the body stream, not the Request's Content-Length
      // header. A plain stream has no known total size. FixedLengthStream
      // passes bytes through, checks their count, and gives R2 that size.
      const body = length === undefined
        ? value
        : (value as ReadableStream<Uint8Array>).pipeThrough(new FixedLengthStream(length));
      await this.env.STORAGE.put(bucketKey, body);
    } catch (error) {
      if (inserted) this.sql.exec("DELETE FROM bucket_items_v1 WHERE key = ?", key);
      throw error;
    }
    if (!inserted) {
      // If there was already a value, make it null only after R2 succeeds.
      this.sql.exec(
        "UPDATE bucket_items_v1 SET value = NULL, etag = NULL, wrapped = ? WHERE key = ?",
        wrapped, key,
      );
    }
  }

  private async put(key: string, request: Request) {
    if (this.deleted) return new Response("Bucket not found", { status: 404 });
    if (!request.body) return new Response("Missing body", { status: 400 });
    const owner = request.headers.get("Graffiti-Bucket-Owner");
    const wrapped = request.headers.get("Graffiti-Bucket-Export-Key");
    if (!owner || !/^[A-Za-z0-9_-]{43}$/.test(owner) || !wrapped || wrapped.length > 4096 ||
      !/^[A-Za-z0-9_.-]+$/.test(wrapped)) return new Response("Missing or invalid encrypted bucket headers", { status: 400 });
    const previous = this.sql.exec<{ fingerprint: string }>("SELECT fingerprint FROM bucket_owner_v1 WHERE id = 1").toArray()[0];
    if (previous && previous.fingerprint !== owner) {
      return new Response("This bucket uses another account recovery code", { status: 409 });
    }
    const lengthHeader = request.headers.get("Content-Length");
    const length = lengthHeader === null ? NaN : Number(lengthHeader);
    if (Number.isSafeInteger(length) && length > MAX_VALUE_SIZE) {
      return new Response("Body is too large", { status: 413 });
    }
    // Pin before an R2 upload can yield. A failed first write cannot leave
    // an empty bucket tied to a credential that never stored an item.
    if (!previous) this.sql.exec("INSERT INTO bucket_owner_v1 (id, fingerprint) VALUES (1, ?)", owner);
    try {
      return await this.putContents(key, request, wrapped, length);
    } finally {
      if (!previous) this.sql.exec("DELETE FROM bucket_owner_v1 WHERE NOT EXISTS (SELECT 1 FROM bucket_items_v1)");
    }
  }

  private async putContents(key: string, request: Request, wrapped: string, length: number) {
    const bucketKey = `${this.bucketId}/${key}`;
    if (Number.isSafeInteger(length) && length > SMALL_VALUE_LIMIT) {
      // If the object is large, put it in big storage (R2)
      await this.putLarge(key, bucketKey, request.body!, wrapped, length);
      return new Response(null, { status: 201 });
    }

    // Without a known length, buffer under the existing 25 MB upload limit.
    const value = new Uint8Array(await request.arrayBuffer());
    if (value.length > MAX_VALUE_SIZE) return new Response("Body is too large", { status: 413 });
    if (value.length > SMALL_VALUE_LIMIT) {
      // If it is too big, put it in big storage
      await this.putLarge(key, bucketKey, value, wrapped);
    } else {
      // Otherwise put it in small storage (SQL)
      const etag = await etagFor(value);
      this.sql.exec(
        "INSERT OR REPLACE INTO bucket_items_v1 (key, value, etag, wrapped) VALUES (?, ?, ?, ?)",
        key,
        value,
        etag,
        wrapped,
      );
      await this.env.STORAGE.delete(bucketKey);
    }
    return new Response(null, { status: 201 });
  }

  async deleteValue(key: string) {
    return this.write(() => this.delete(key));
  }

  private async delete(key: string) {
    if (this.deleted) return new Response("Bucket not found", { status: 404 });
    const bucketKey = `${this.bucketId}/${key}`;
    // Delete R2 first so a failed R2 delete cannot produce a false 404.
    await this.env.STORAGE.delete(bucketKey);
    this.sql.exec("DELETE FROM bucket_items_v1 WHERE key = ?", key);
    return new Response(null, { status: 204 });
  }

  async exportKeys(cursor?: string) {
    await this.writes;
    if (this.deleted) return { keys: [], cursor: null };
    const rows = this.sql
      .exec<{ key: string; wrapped: string }>(
        "SELECT key, wrapped FROM bucket_items_v1 WHERE key > ? ORDER BY key LIMIT ?",
        cursor ?? "",
        EXPORT_PAGE_SIZE + 1,
      )
      .toArray();
    const keys = rows.slice(0, EXPORT_PAGE_SIZE).map(row => ({ locator: row.key, wrapped: row.wrapped }));
    return {
      keys,
      cursor: rows.length > EXPORT_PAGE_SIZE ? keys.at(-1)!.locator : null,
    };
  }

  async deleteBucket() {
    return this.write(async () => {
      // Reject future reads and writes before removing the stored bytes. If
      // R2 fails, the service row remains and deletion can be retried.
      this.sql.exec("INSERT OR IGNORE INTO deleted_bucket (id) VALUES (1)");
      this.deleted = true;

      while (true) {
        const keys = this.sql
          .exec<{ key: string }>("SELECT key FROM bucket_items_v1 LIMIT ?", EXPORT_PAGE_SIZE)
          .toArray()
          .map(({ key }) => key);
        if (!keys.length) break;

        await this.env.STORAGE.delete(keys.map((key) => `${this.bucketId}/${key}`));
        this.sql.exec(
          `DELETE FROM bucket_items_v1 WHERE key IN (${keys.map(() => "?").join(", ")})`,
          ...keys,
        );
      }
    });
  }
}
