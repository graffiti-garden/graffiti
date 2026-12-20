import {
  GraffitiErrorCursorExpired,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";
import { byteArraysToBlobs, graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { decode } from "@ipld/dag-cbor";
import { cacheBatch, createCache } from "../../../0-shared/cache.js";
import type { Write } from "./types.js";

// Version pending writes separately so a change to discovery's caches
// never discards unsent posts.
export const OUTBOX_VERSION = 2;

export type Pending<T> = Write<T> & {
  started?: true;
  // Once the write succeeds, only the missed destinations need another try.
  remainingDestinations?: string[];
  // Measured from the first failed send, even across restarts.
  expiresAt?: number;
  delay?: number;
  // Keep the grace deadline when retrying, including across refreshes.
  due: number;
  retryAt?: number;
  sequence: number;
};
type Change = {
  object: GraffitiObjectBase;
  state: "pending" | "deleting" | "deleted" | "uncertain";
};

// The outbox already has each pending post. Keep its URL in the log so
// a continuation can find it only while it is still pending. A tombstone
// needs the original object even after the write has gone away.
type JournalEntry = (Change | { url: string }) & { sequence: number };

function localChange(write: Write<unknown>): Change {
  return { object: write.object, state: write.tombstone ? "deleting" : "pending" };
}

// Readers outside the most recent changes can restart discovery.
const HISTORY = 1024;
// Each entry can include a large object. Limit simultaneous reads.
const BATCH_SIZE = 8;

// Restore blobs only in the object. All other data stays opaque.
function restoreValue(object: GraffitiObjectBase) {
  object.value = byteArraysToBlobs(object.value);
}

/** Pending writes and the recent changes needed to continue discovery. */
export class OutboxStore<T> {
  private constructor(
    private readonly writes: Awaited<ReturnType<typeof createCache<Pending<T>>>>,
    private readonly changes: Awaited<
      ReturnType<typeof createCache<JournalEntry | number>>
    >,
  ) {}

  /** Only acknowledge a local write if we can recover it after a reload. */
  static async open<T>() {
    const name = `graffiti-decentralized-outbox-v${OUTBOX_VERSION}`;
    const codec = { encode: graffitiToCBOR, decode };
    const [writes, changes] = await Promise.all([
      createCache<Pending<T>>(`${name}:writes`, codec),
      createCache<JournalEntry | number>(`${name}:changes`, codec),
    ]);
    if (writes.shared && changes.shared) return new OutboxStore<T>(writes, changes);
  }

  async get(url: string) {
    const write = await this.writes.get(url);
    if (write) restoreValue(write.object);
    return write;
  }

  // Reconcile pending results without loading the stored object values.
  async pendingUrls() {
    return new Set(await this.writes.keys());
  }

  private async mapWrites<R>(select: (write: Pending<T>) => R | undefined) {
    const values = await cacheBatch(
      await this.writes.keys(),
      async (key) => {
        const write = await this.writes.get(key);
        if (write) return select(write);
      },
      BATCH_SIZE,
    );
    return values.filter((value): value is R => value !== undefined);
  }

  deadlines() {
    return this.mapWrites(({ object, due, retryAt, remainingDestinations }) => ({
      remainingDestinations,
      url: object.url,
      actor: object.actor,
      due,
      retryAt,
    }));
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
    return this.change(localChange(write), async (sequence) => {
      const record = {
        ...write,
        sequence,
        due: Date.now() + gracePeriod,
      };
      await this.writes.set(write.object.url, record);
      return record;
    });
  }

  /** Tell readers about a cancelled post, or invalidate an unconfirmed result. */
  async cancel(write: Write<T>, state: "deleted" | "uncertain" = "deleted") {
    const { object } = write;
    await this.change({ object, state }, () => this.writes.delete(object.url));
  }

  async read(since?: number) {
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
      });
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
        const write = await this.writes.get(change.url);
        if (write?.sequence === version && !write.remainingDestinations)
          return localChange(write);
      },
      BATCH_SIZE,
    );
    const latest = new Map<string, Change>();
    for (const entry of entries) {
      if (entry) latest.set(entry.object.url, entry);
    }
    for (const entry of latest.values()) restoreValue(entry.object);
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
    // Bound the wait for another tab. Once acquired, let the write finish.
    return this.writes.lock(work, "exclusive", url, AbortSignal.timeout(30_000));
  }
}
