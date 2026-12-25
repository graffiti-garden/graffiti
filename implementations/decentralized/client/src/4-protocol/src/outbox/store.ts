import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorTooLarge,
  type GraffitiObjectBase,
  type GraffitiObjectUrl,
} from "@graffiti-garden/api";
import {
  byteArraysToBlobs,
  fitsMaxSize,
  graffitiToCBOR,
} from "@graffiti-garden/api/utilities";
import { decode } from "@ipld/dag-cbor";
import { cacheBatch, createCache } from "../../../0-shared/cache.js";
import type { Write } from "./types.js";

// Version pending writes separately so a change to discovery's caches
// never discards unsent posts.
export const OUTBOX_VERSION = 2;

export type Pending<T> = Write<T> & {
  started?: true;
  // A failed flush leaves the write available for an explicit retry.
  paused?: true;
  // Once the write succeeds, only the missed destinations need another try.
  remainingDestinations?: string[];
  announcementFailures?: number;
  // Keep the grace deadline when retrying, including across refreshes.
  due: number;
  retryAt?: number;
  sequence: number;
};

// A permanent failure replaces the queued write. We only need enough
// information to report the error when the author calls flush.
type Failure = { actor: string; failure: "tooLarge" | "deleted" };

type Change =
  | { object: GraffitiObjectBase; state: "pending" }
  | {
      object: GraffitiObjectBase | Omit<GraffitiObjectBase, "value"> | GraffitiObjectUrl;
      state: "deleting" | "deleted";
    };

// The outbox already has each pending post. Keep its URL in the log so
// a continuation can find it only while it is still pending.
type JournalEntry = (Change | GraffitiObjectUrl) & { sequence: number };

function localChange(write: Write<unknown>): Change {
  return { object: write.object, state: write.tombstone ? "deleting" : "pending" };
}

/** Keep the original object for a tombstone up to the default discovery limit. */
async function deletionChange(
  object: GraffitiObjectBase,
  reason: "cancelled" | "deleting" | "deleted",
): Promise<Change> {
  const cancelled = reason === "cancelled";
  const state = cancelled ? "deleted" : reason;
  if (await fitsMaxSize(object)) return { object, state };

  // For larger objects, keep just enough to tell which cursors to expire.
  // A cursor remembers the URLs of pending posts it showed.
  if (cancelled) return { object: { url: object.url }, state };

  // Once a post reaches an inbox, the cursor no longer remembers its URL.
  // Keep the channels, author and allowed list to tell who could have seen it.
  const { value, ...metadata } = object;
  return { object: metadata, state };
}

// Readers outside the most recent changes can restart discovery.
const HISTORY = 1024;
// Each entry can include a large object. Limit simultaneous reads.
const BATCH_SIZE = 8;

// Keep a small list of channels with the write so discovery can skip unrelated
// uploads without decoding their bytes. The header and body are saved together.
// For long lists we can always check the object itself.
function writeHeaders(write: Pending<unknown> | Failure) {
  if ("failure" in write || write.remainingDestinations) return { "X-Channels": "[]" };
  const channels = encodeURIComponent(JSON.stringify(write.object.channels));
  if (channels.length <= 4096) return { "X-Channels": channels };
}

// Restore blobs only in the object. All other data stays opaque.
function restoreValue(object: GraffitiObjectBase) {
  object.value = byteArraysToBlobs(object.value);
}

/** Pending writes and the recent changes needed to continue discovery. */
export class OutboxStore<T> {
  private constructor(
    private readonly writes: Awaited<
      ReturnType<typeof createCache<Pending<T> | Failure>>
    >,
    private readonly changes: Awaited<
      ReturnType<typeof createCache<JournalEntry | number>>
    >,
  ) {}

  /** Only acknowledge a local write if we can recover it after a reload. */
  get persistent() {
    return this.writes.shared && this.changes.shared;
  }

  static async open<T>() {
    const name = `graffiti-decentralized-outbox-v${OUTBOX_VERSION}`;
    const codec = { encode: graffitiToCBOR, decode };
    const [writes, changes] = await Promise.all([
      createCache<Pending<T> | Failure>(`${name}:writes`, {
        ...codec,
        headers: writeHeaders,
      }),
      createCache<JournalEntry | number>(`${name}:changes`, codec),
    ]);
    return new OutboxStore<T>(writes, changes);
  }

  /** Only flush needs to report a permanent failure. Other callers skip it. */
  async get(url: string, flushAs?: string) {
    const write = await this.writes.get(url);
    if (!write) return;
    if ("failure" in write) {
      if (flushAs === undefined) return;
      if (write.actor !== flushAs) throw new GraffitiErrorForbidden();
      if (write.failure === "tooLarge")
        throw new GraffitiErrorTooLarge("Post exceeds the bucket's size limit");
      throw new GraffitiErrorNotFound("The uploaded post has been removed");
    }
    restoreValue(write.object);
    return write;
  }

  // Include both pending and failed writes without loading the object values.
  async undeliveredUrls() {
    return new Set(await this.writes.keys());
  }

  private async mapWrites<R>(
    select: (write: Pending<T>) => R | undefined,
    include?: (headers: Headers) => boolean,
  ) {
    const values = await cacheBatch(
      await this.writes.keys(),
      async (key) => {
        const write = await this.writes.get(key, include);
        if (write && "object" in write) return select(write);
      },
      BATCH_SIZE,
    );
    return values.filter((value): value is R => value !== undefined);
  }

  deadlines() {
    return this.mapWrites(({ object, due, retryAt, remainingDestinations, paused }) => {
      if (paused) return;
      return { url: object.url, actor: object.actor, due, retryAt, remainingDestinations };
    });
  }

  // This lock protects only short local changes, never network requests.
  private async change<T>(entry: Change, work: (sequence: number) => Promise<T>) {
    const changes = this.changes;
    return changes.lock(async () => {
      const sequence = (((await changes.get("clock")) as number | undefined) ?? 0) + 1;
      await changes.set("clock", sequence);
      const result = await work(sequence);
      try {
        await changes.set(`change:${sequence % HISTORY}`, {
          ...(entry.state === "pending" ? { url: entry.object.url } : entry),
          sequence,
        });
      } catch {
        // Pending data is already saved or removed. A missing journal entry expires
        // discovery's cursor; a fresh query reads the pending writes again.
      }
      return result;
    });
  }

  async put(write: Write<T>, gracePeriod: number) {
    const change = write.tombstone
      ? await deletionChange(write.object, "deleting")
      : localChange(write);
    return this.change(change, async (sequence) => {
      const record = {
        ...write,
        sequence,
        due: Date.now() + gracePeriod,
      };
      await this.writes.set(write.object.url, record);
      return record;
    });
  }

  /** In-memory writes have no deadline or optimistic change to report. */
  saveMissedSends(write: Write<T>, failed: Set<string>) {
    return this.update({
      ...write,
      remainingDestinations: [...failed],
      started: true,
      paused: true,
      due: 0,
      sequence: 0,
    });
  }

  /** Retract a cancelled or permanently failed post from local discovery. */
  async cancel({ object }: Write<T>, failure?: Failure["failure"]) {
    // An upload deleted before we finished sending may have reached some inboxes.
    const change = await deletionChange(
      object,
      failure === "deleted" ? "deleted" : "cancelled",
    );
    await this.change(change, () =>
      failure
        ? this.writes.set(object.url, { actor: object.actor, failure })
        : this.writes.delete(object.url),
    );
  }

  async read(since?: number, channels?: string[]) {
    const include = (headers: Headers) => {
      const saved = headers.get("X-Channels");
      if (!saved || !channels) return true;
      const indexed: string[] = JSON.parse(decodeURIComponent(saved));
      return indexed.some((channel) => channels.includes(channel));
    };
    const changes = this.changes;
    const sequence = await changes.lock(
      async () => ((await changes.get("clock")) as number | undefined) ?? 0,
      "shared",
    );
    // Release the write lock before reading bodies. A slow reader must not
    // delay new posts or use up their grace period.
    if (since === undefined) {
      const entries = await this.mapWrites((write) => {
        if (write.remainingDestinations || write.sequence > sequence) return;
        restoreValue(write.object);
        return localChange(write);
      }, include);
      return { sequence, entries };
    }
    if (since > sequence || sequence - since > HISTORY)
      throw new GraffitiErrorCursorExpired();
    const entries = await cacheBatch(
      Array.from({ length: sequence - since }, (_, i) => since + i + 1),
      async (version) => {
        const change = await changes.get(`change:${version % HISTORY}`);
        if (typeof change !== "object" || change.sequence !== version)
          throw new GraffitiErrorCursorExpired();
        if ("object" in change) return change;
        // Once the post was delivered, read it from the inbox. A different
        // device may already have deleted it.
        const write = await this.writes.get(change.url, include);
        if (!write || "failure" in write) return;
        if (write.sequence === version && !write.remainingDestinations)
          return localChange(write);
      },
      BATCH_SIZE,
    );
    const latest = new Map<string, Change>();
    for (const entry of entries) {
      if (entry) latest.set(entry.object.url, entry);
    }
    for (const entry of latest.values()) {
      if ("value" in entry.object) restoreValue(entry.object);
    }
    return { sequence, entries: [...latest.values()] };
  }

  /** Only a write that has never started can be cancelled entirely locally. */
  async start(pending: Pending<T>) {
    if (pending.started) return;
    await this.writes.set(pending.object.url, { ...pending, started: true });
    pending.started = true;
  }

  async checkpoint(pending: Pending<T>, data: T) {
    await this.update({ ...pending, data });
    pending.data = data;
  }

  // Scheduling metadata does not change the object or discovery history.
  async update(pending: Pending<T>) {
    await this.writes.set(pending.object.url, pending);
  }

  async remove(url: string) {
    await this.writes.delete(url);
  }

  /** Serialize publication and cancellation of one URL, including across tabs. */
  lock<T>(url: string, work: () => Promise<T>): Promise<T> {
    // A flush or delete may have to wait for a large upload to finish.
    return this.writes.lock(work, "exclusive", url);
  }
}
