import {
  GraffitiErrorCursorExpired,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";
import { cacheBatch, OutboxCache, withLock } from "./cache.js";
import type { PreparedPost } from "./index.js";

type Pending<Prepared> = {
  post: Prepared;
  // Keep the grace deadline when retrying, including across refreshes.
  due: number;
  retryAt?: number;
  sequence: number;
};
type Change = {
  object: GraffitiObjectBase;
  tombstone?: true;
  sequence: number;
};
// Canceled posts need tombstones for existing discovery cursors. Keep only a
// bounded window of changes; readers outside it can restart discovery.
const HISTORY = 1024;

/** Pending posts and a bounded change log; published objects belong to graffiti. */
export class OutboxStore<Prepared extends PreparedPost> {
  private readonly posts;
  private readonly changes;

  constructor(readonly name: string) {
    this.posts = new OutboxCache<Pending<Prepared>>(`${name}:posts`);
    this.changes = new OutboxCache<Change | number>(`${name}:changes`);
  }

  get(url: string) {
    return this.posts.get(url);
  }

  async all() {
    const values = await cacheBatch(await this.posts.keys(), (key) =>
      this.posts.get(key),
    );
    return values.filter(
      (value): value is Pending<Prepared> => value !== undefined,
    );
  }

  // This lock protects only short local changes, never network requests.
  private async change<T>(
    object: GraffitiObjectBase,
    work: (sequence: number) => Promise<T>,
    tombstone?: true,
  ) {
    const changes = this.changes;
    return withLock(changes.name, async () => {
      const sequence =
        (((await changes.get("clock")) as number | undefined) ?? 0) + 1;
      await changes.set("clock", sequence);
      const result = await work(sequence);
      try {
        // Implementations may return an explicit undefined allowed list;
        // CBOR represents this by omitting the optional property.
        const { allowed, ...publicObject } = object;
        await changes.set(`change:${sequence % HISTORY}`, {
          object: allowed === undefined ? publicObject : object,
          sequence,
          ...(tombstone ? { tombstone } : {}),
        });
      } catch {
        // Publication data is already saved. A missing journal entry expires
        // discovery's cursor; a fresh query reads the pending posts again.
      }
      return result;
    });
  }

  async put(post: Prepared, gracePeriod: number) {
    return this.change(post.object, async (sequence) => {
      const record = {
        post,
        sequence,
        due: Date.now() + gracePeriod,
      };
      await this.posts.set(post.object.url, record);
      return record;
    });
  }

  async cancel(object: GraffitiObjectBase) {
    await this.change(object, () => this.posts.delete(object.url), true);
  }

  async read(since?: number) {
    const changes = this.changes;
    const sequence = await withLock(
      changes.name,
      async () => ((await changes.get("clock")) as number | undefined) ?? 0,
      "shared",
    );
    // Release the write lock before reading bodies. A slow reader must not
    // delay new posts or use up their grace period.
    if (since === undefined) {
      const posts = (await this.all()).filter(
        (post) => post.sequence <= sequence,
      );
      return {
        sequence,
        entries: posts.map(({ post }) => ({ object: post.object })),
      };
    }
    if (since > sequence || sequence - since > HISTORY)
      throw new GraffitiErrorCursorExpired();
    const entries = await cacheBatch(
      Array.from({ length: sequence - since }, (_, i) => since + i + 1),
      async (version) => {
        const change = await changes.get(`change:${version % HISTORY}`);
        if (typeof change !== "object" || change.sequence !== version)
          throw new GraffitiErrorCursorExpired();
        return change;
      },
    );
    return {
      sequence,
      entries: [
        ...new Map(entries.map((entry) => [entry.object.url, entry])).values(),
      ],
    };
  }

  // Scheduling metadata does not change the object or discovery's history.
  async update(pending: Pending<Prepared>) {
    await this.posts.set(pending.post.object.url, pending);
  }

  async remove(url: string) {
    await this.posts.delete(url);
  }

  /** Serialize publication and cancellation of one URL, including across tabs. */
  lock<T>(url: string, work: () => Promise<T>): Promise<T> {
    return withLock(`${this.name}:post:${url}`, work);
  }
}
