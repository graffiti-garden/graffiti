import { encode, decode } from "@ipld/dag-cbor";

// Discovery cursors depend on these stores. Bump them together when their format changes.
export const DISCOVERY_CACHE_VERSION = 11;
export const discoveryCacheName = (store: string) => `graffiti-discovery-v${DISCOVERY_CACHE_VERSION}-${store}`;

// Safari can discard iframe IndexedDB on exit; its partitioned Cache API persists.
// Each store stays on this origin and is separate for each embedding website.
export async function createCache<T>(
  store: string,
  codec: {
    encode(value: T): Uint8Array | Promise<Uint8Array>;
    decode(bytes: ArrayBuffer): T;
  } = { encode, decode },
) {
  const name = discoveryCacheName(store);
  const locks = globalThis.navigator?.locks;
  let cache: Cache | undefined;
  if (globalThis.caches && locks) {
    try { cache = await caches.open(name); } catch {}
  }
  // Node and browsers that block storage keep the existing in-memory behavior.
  const memory = new Map<string, T>();
  let pending: Promise<unknown> = Promise.resolve();
  // Cache requires HTTP-shaped keys. These URLs are only keys, never fetched.
  const url = (key: string) => `https://graffiti.invalid/?key=${encodeURIComponent(key)}`;

  return {
    shared: cache !== undefined,
    async get(key: string): Promise<T | undefined> {
      if (!cache) return structuredClone(memory.get(key));
      const response = await cache.match(url(key));
      return response ? codec.decode(await response.arrayBuffer()) : undefined;
    },
    async set(key: string, value: T): Promise<void> {
      if (!cache) { memory.set(key, structuredClone(value)); return; }
      const bytes = await codec.encode(value);
      await cache.put(url(key), new Response(bytes as Uint8Array<ArrayBuffer>, {
        headers: { "Content-Type": "application/cbor" },
      }));
    },
    async delete(key: string): Promise<void> {
      if (cache) await cache.delete(url(key));
      else memory.delete(key);
    },
    // Cache.put replaces one entry atomically, but read/modify/write needs a
    // lock across tabs. Memory-only stores need only an instance-local queue.
    lock<R>(work: () => Promise<R>, mode: LockMode = "exclusive"): Promise<R> {
      if (cache && locks) return locks.request(`graffiti:cache:${name}`, { mode }, work);
      const result = pending.then(work, work);
      pending = result.catch(() => {});
      return result;
    },
  };
}

/** Bound concurrent response streams, and finish in-flight work before unlocking. */
export async function cacheBatch<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const values: R[] = [];
  for (let start = 0; start < items.length; start += 128) {
    const results = await Promise.allSettled(items.slice(start, start + 128).map(work));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      values.push(result.value);
    }
  }
  return values;
}
