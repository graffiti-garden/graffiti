import { CACHE_BATCH_SIZE } from "../../../../0-shared/cache.js";
import { Batches } from "../../../../0-shared/batches.js";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import type { InboxMessage, Inboxes } from "../../../index.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/webcrypto.js";
import { encode as dagCborEncode } from "@ipld/dag-cbor";
import { type infer as infer_, string, object, nonnegative, int } from "zod/mini";
import { commitQuery, createMessageStore, replayQuery } from "./message-store.js";
import type { MessageStore, CacheQueryValue } from "./message-store.js";

// A stalled tab should not make peers wait indefinitely. This only bounds
// lock acquisition; the HTTP client's deadline bounds the request afterward.
const INBOX_LOCK_WAIT_TIMEOUT_MS = 30_000;

type InboxQuery = Parameters<Inboxes["query"]>[1];

const CursorSchema = object({
  filterHash: string(),
  version: string(),
  numSeen: int().check(nonnegative()),
});

function parseCursor(encoded: string) {
  try {
    return CursorSchema.parse(JSON.parse(encoded));
  } catch {
    throw new GraffitiErrorCursorExpired("Invalid inbox history cursor");
  }
}

function cursor(filterHash: string, query: CacheQueryValue, numSeen = query.count) {
  return {
    cursor: JSON.stringify({
      filterHash,
      version: query.version,
      numSeen,
    } satisfies infer_<typeof CursorSchema>),
  };
}

async function hash(value: unknown) {
  return bytesToHex(await sha256(dagCborEncode(value)));
}

// Message IDs are scoped to an inbox. A reader can only recover bodies
// that an earlier query returned under the same access grant.
function messageScope(endpoint: string, token?: string) {
  return hash([endpoint, token || null]);
}

type Scan = {
  batches: Batches<InboxMessage>;
  failedAtStart?: boolean;
  readers: number;
  previous?: CacheQueryValue;
  ids: string[];
  pins: (boolean | undefined)[];
  batch: InboxMessage[];
  reading?: Promise<void>;
  complete?: CacheQueryValue;
};

// Instances sharing the same browser cache can join an unfinished poll too.
// A different tab can reuse its committed checkpoint once the scan finishes.
const sharedScans = new WeakMap<CacheStorage, Map<string, Scan>>();

export class InboxHistory {
  private store_?: Promise<MessageStore>;
  private readonly localScans = new Map<string, Scan>();

  constructor(
    private readonly provider: Pick<Inboxes, "query">,
    private readonly batchSize = CACHE_BATCH_SIZE,
    private readonly openStore: () => Promise<MessageStore> = createMessageStore,
  ) {}

  protected get store() {
    this.store_ ??= this.openStore();
    return this.store_;
  }

  async getMessage(
    endpoint: string,
    messageId: string,
    { token }: Parameters<Inboxes["getMessage"]>[2] = {},
  ) {
    const scope = await messageScope(endpoint, token);
    return (await this.store).getMessage(scope, messageId);
  }

  protected async withQueryLock<T>(
    key: string,
    useLock: boolean,
    work: () => Promise<T>,
  ): Promise<T> {
    if (!useLock) return work();
    const signal = AbortSignal.timeout(INBOX_LOCK_WAIT_TIMEOUT_MS);
    let acquired = false;
    try {
      return await navigator.locks.request(
        `graffiti:inbox:${key}`,
        { mode: "exclusive", signal },
        async () => {
          acquired = true;
          return work();
        },
      );
    } catch (error) {
      if (!acquired && signal.aborted)
        throw new Error("Timed out waiting for another tab's inbox query", {
          cause: error,
        });
      throw error;
    }
  }

  /**
   * Keep immutable bodies as they arrive. Only a completed service stream can
   * advance the durable cursor. Concurrent readers share the in-progress scan
   * but keep their own offsets, and never hold a browser lock across a yield.
   */
  async *query(
    inboxUrl: string,
    query: InboxQuery,
    { token, refresh = true }: Parameters<Inboxes["query"]>[2] = {},
  ): AsyncGenerator<InboxMessage, { cursor: string }> {
    const filter = "cursor" in query ? undefined : structuredClone(query);
    const checkpoint = "cursor" in query ? parseCursor(query.cursor) : undefined;
    // Never trust a cursor to choose another reader's cache. Recompute the
    // key from this call's endpoint and token, even for a continuation.
    const filterHash = checkpoint?.filterHash ?? (await hash(filter));
    const scope = await messageScope(inboxUrl, token);
    const key = await hash([scope, filterHash]);
    const store = await this.store;
    const shared = store.shared && globalThis.caches;
    const scans = shared
      ? (sharedScans.get(shared) ?? new Map<string, Scan>())
      : this.localScans;
    if (shared) sharedScans.set(shared, scans);
    const lock = <T>(work: () => Promise<T>) =>
      this.withQueryLock(key, store.shared, work);
    const initial = (await store.getQuery(key))?.generation;
    const offset = checkpoint?.numSeen ?? 0;

    const open = async () => {
      const previous = await store.getQuery(key);
      if (
        checkpoint &&
        (checkpoint.version !== previous?.version || offset > previous.count)
      )
        throw new GraffitiErrorCursorExpired("Cursor is stale");
      if (previous && (previous.generation !== initial || !refresh))
        return { cached: previous };

      const running = scans.get(key);
      if (
        running &&
        !running.complete &&
        running.previous?.generation === previous?.generation
      ) {
        running.readers++;
        return { scan: running };
      }
      const stream = this.provider.query(
        inboxUrl,
        previous ? { cursor: previous.cursor } : filter!,
        { token },
      );
      const batches = new Batches(stream, this.batchSize);
      const scan: Scan = {
        batches,
        readers: 1,
        previous,
        ids: [],
        pins: [],
        batch: [],
      };
      scans.set(key, scan);
      return { scan };
    };

    // Commit a batch of bodies together so a cache round trip per message
    // doesn't serialize consumers that can process many arrivals at once.
    const readBatch = async (scan: Scan) => {
      const { items: batch, cursor: nextCursor } = await scan.batches
        .read()
        .catch((error) => {
          scan.failedAtStart =
            !scan.ids.length && !(error instanceof GraffitiErrorCursorExpired);
          throw error;
        });
      await store.setMessages(scope, batch);
      scan.batch = batch;
      for (const message of batch) {
        scan.ids.push(message.messageId);
        scan.pins.push(message.pinnedByMe);
      }
      if (nextCursor !== undefined)
        scan.complete = await commitQuery(
          store,
          key,
          scan.previous,
          scan.ids,
          nextCursor,
        );
      scan.reading = undefined;
    };

    for (;;) {
      let active: Scan | undefined;
      try {
        // Recheck the checkpoint and fetch the first batch under the same
        // lock. A waiting tab can reuse a completed poll without contacting the inbox.
        const { cached, scan } = await lock(async () => {
          const result = await open();
          active = result.scan;
          if (active && !active.ids.length) {
            active.reading ??= readBatch(active);
            await active.reading;
          }
          return result;
        });
        const previous = cached ?? scan?.previous;
        if (previous) {
          const replay = replayQuery(store, scope, key, previous, offset);
          let canRestart = !checkpoint;
          try {
            for await (const message of replay) {
              canRestart = false;
              yield message;
            }
          } catch (error) {
            // Replay drops history with missing bodies. A fresh query can
            // start over if no results have reached its caller yet.
            if (
              canRestart &&
              error instanceof GraffitiErrorCursorExpired &&
              !(await store.getQuery(key))
            )
              continue;
            throw error;
          }
        }
        if (cached) return cursor(filterHash, cached);

        for (let i = 0; ; i++) {
          if (i === scan.ids.length && !scan.complete) {
            scan.reading ??= lock(() => readBatch(scan));
            await scan.reading;
          }
          if (i === scan.ids.length && scan.complete)
            return cursor(filterHash, scan.complete, (scan.previous?.count ?? 0) + i);

          // Only slower readers need to fetch an earlier batch from the cache.
          const index = i - (scan.ids.length - scan.batch.length);
          if (index >= 0) {
            yield structuredClone(scan.batch[index]);
          } else {
            const message = await store.getMessage(scope, scan.ids[i]);
            if (!message) throw new GraffitiErrorCursorExpired("Missing inbox message");
            yield { ...message, pinnedByMe: scan.pins[i] };
          }
        }
      } catch (error) {
        const scan = active;
        if (!scan) throw error;
        if (scans.get(key) === scan) scans.delete(key);
        // Back off repeated discovery polls after releasing the lock. A URL
        // lookup should be able to try another inbox immediately.
        if (scan.failedAtStart && !(filter && "url" in filter))
          await new Promise((resolve) => setTimeout(resolve, 5000));
        // Only a fresh query can restart after its initial cursor expires.
        if (
          scan.ids.length ||
          scan.complete ||
          !(error instanceof GraffitiErrorCursorExpired) ||
          !scan.previous
        )
          throw error;
        await lock(async () => {
          if ((await store.getQuery(key))?.generation === scan.previous?.generation)
            await store.deleteQuery(key);
        });
        if (checkpoint) throw error;
      } finally {
        const scan = active;
        if (scan && --scan.readers === 0) {
          if (scans.get(key) === scan) scans.delete(key);
          await scan.batches.close();
        }
      }
    }
  }
}
