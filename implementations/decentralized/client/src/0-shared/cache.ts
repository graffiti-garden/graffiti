import { encode, decode } from "@ipld/dag-cbor";

// Safari can discard iframe IndexedDB on exit; its partitioned Cache API persists.
// Each store stays on this origin and is separate for each embedding website.
export async function createCache<T>(
  name: string,
  codec: {
    encode(value: T): Uint8Array | Promise<Uint8Array>;
    decode(bytes: ArrayBuffer): T;
  } = { encode, decode },
) {
  let locks: LockManager | undefined;
  let cache: Cache | undefined;
  // In some embedding contexts even accessing the storage APIs can throw.
  try {
    locks = globalThis.navigator?.locks;
    if (locks) cache = await globalThis.caches?.open(name);
  } catch {}
  // Node and browsers that block storage keep the existing in-memory behavior.
  const memory = new Map<string, T>();
  let pending: Promise<unknown> = Promise.resolve();
  // Cache requires HTTP-shaped keys. These URLs are only keys, never fetched.
  const url = (key: string) =>
    `https://graffiti.invalid/?key=${encodeURIComponent(key)}`;

  return {
    shared: cache !== undefined,
    async keys(): Promise<string[]> {
      if (!cache) return [...memory.keys()];
      return (await cache.keys()).map(
        (request) => new URL(request.url).searchParams.get("key")!,
      );
    },
    async has(key: string): Promise<boolean> {
      return cache ? (await cache.keys(url(key))).length > 0 : memory.has(key);
    },
    async get(key: string): Promise<T | undefined> {
      if (!cache) return structuredClone(memory.get(key));
      const response = await cache.match(url(key));
      return response ? codec.decode(await response.arrayBuffer()) : undefined;
    },
    async set(key: string, value: T): Promise<void> {
      if (!cache) {
        memory.set(key, structuredClone(value));
        return;
      }
      const bytes = await codec.encode(value);
      await cache.put(
        url(key),
        new Response(bytes as Uint8Array<ArrayBuffer>, {
          headers: { "Content-Type": "application/cbor" },
        }),
      );
    },
    async delete(key: string): Promise<void> {
      if (cache) await cache.delete(url(key));
      else memory.delete(key);
    },
    // Cache.put replaces one entry atomically, but read/modify/write needs a
    // lock across tabs. Memory-only stores need only an instance-local queue.
    lock<R>(
      work: () => Promise<R>,
      mode: LockMode = "exclusive",
      scope = "",
      signal?: AbortSignal,
    ): Promise<R> {
      if (cache && locks)
        return locks.request(`graffiti:cache:${name}${scope}`, { mode, signal }, work);
      const result = pending.then(work, work);
      pending = result.catch(() => {});
      return result;
    },
  };
}

export const CACHE_BATCH_SIZE = 128;

/** Bound concurrent response streams, and finish in-flight work before unlocking. */
export async function cacheBatch<T, R>(
  items: T[],
  work: (item: T) => Promise<R>,
  batchSize = CACHE_BATCH_SIZE,
): Promise<R[]> {
  const values: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    const batch = items.slice(start, start + batchSize);
    const results = await Promise.allSettled(batch.map(work));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}
