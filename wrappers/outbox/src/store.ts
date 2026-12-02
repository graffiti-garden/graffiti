import {
  GraffitiErrorCursorExpired,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";
import { cacheBatch, OutboxCache, withLock } from "./cache.js";
import type { PreparedPost } from "./index.js";

type Write<Prepared> =
  | { data: Prepared; tombstone?: false }
  | { data: PreparedPost; tombstone: true };
type Pending<Prepared> = Write<Prepared> & {
  // Keep the grace deadline when retrying, including across refreshes.
  due: number;
  retryAt?: number;
  sequence: number;
};
type Change = {
  object: GraffitiObjectBase;
  tombstone?: true;
  // Queued writes await backend acknowledgement; cancellations are local-only.
  pending?: true;
  sequence: number;
};
// Discovery must replay optimistic writes and rollbacks. Keep only a bounded
// window of changes; readers outside it can restart discovery.
const HISTORY = 1024;

/** Pending writes and a bounded change log; published objects belong to graffiti. */
export class OutboxStore<Prepared extends PreparedPost> {
  private readonly writes;
  private readonly changes;

  constructor(readonly name: string) {
    this.writes = new OutboxCache<Pending<Prepared>>(`${name}:writes`);
    this.changes = new OutboxCache<Change | number>(`${name}:changes`);
  }

  get(url: string) {
    return this.writes.get(url);
  }

  async all() {
    const values = await cacheBatch(await this.writes.keys(), (key) =>
      this.writes.get(key),
    );
    return values.filter(
      (value): value is Pending<Prepared> => value !== undefined,
    );
  }

  // This lock protects only short local changes, never network requests.
  private async change<T>(
    entry: Omit<Change, "sequence">,
    work: (sequence: number) => Promise<T>,
  ) {
    const changes = this.changes;
    return withLock(changes.name, async () => {
      const sequence =
        (((await changes.get("clock")) as number | undefined) ?? 0) + 1;
      await changes.set("clock", sequence);
      const result = await work(sequence);
      try {
        await changes.set(`change:${sequence % HISTORY}`, {
          ...entry,
          sequence,
        });
      } catch {
        // Pending data is already saved or removed. A missing journal entry expires
        // discovery's cursor; a fresh query reads the pending writes again.
      }
      return result;
    });
  }

  async put(write: Write<Prepared>, gracePeriod: number) {
    return this.change(
      {
        object: write.data.object,
        pending: true,
        ...(write.tombstone ? { tombstone: true } : {}),
      },
      async (sequence) => {
        const record = {
          ...write,
          sequence,
          due: Date.now() + gracePeriod,
        };
        await this.writes.set(write.data.object.url, record);
        return record;
      },
    );
  }

  // Discarding a write reverses its optimistic view: remove a post, or restore
  // an object whose deletion failed. No backend operation is needed here.
  async cancel(write: Write<Prepared>) {
    const { object } = write.data;
    await this.change(
      { object, ...(write.tombstone ? {} : { tombstone: true }) },
      () => this.writes.delete(object.url),
    );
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
      const writes = (await this.all()).filter(
        (write) => write.sequence <= sequence,
      );
      return {
        sequence,
        entries: writes.map(({ data, tombstone }) => ({
          object: data.object,
          pending: true,
          ...(tombstone ? { tombstone: true } : {}),
        })),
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
    await this.writes.set(pending.data.object.url, pending);
  }

  async remove(url: string) {
    await this.writes.delete(url);
  }

  /** Serialize publication and cancellation of one URL, including across tabs. */
  lock<T>(url: string, work: () => Promise<T>): Promise<T> {
    return withLock(`${this.name}:write:${url}`, work);
  }
}
