import { vi } from "vitest";
import { decode } from "@ipld/dag-cbor";

// Only the Cache methods used by the client are needed here. The tests use
// Node's native Web Locks; browser checks exercise the real Cache API too.
export function mockCacheStorage(
  cacheName: (store: string) => string = (name) => name,
) {
  function create() {
    const entries = new Map<string, Response>();
    return {
      entries,
      values: () =>
        Promise.all(
          [...entries.values()].map(async (response) =>
            decode(await response.clone().arrayBuffer()),
          ),
        ),
      match: vi.fn(async (key: string) => entries.get(key)?.clone()),
      keys: vi.fn(async (key?: string) =>
        key === undefined
          ? [...entries.keys()].map((url) => new Request(url))
          : entries.has(key)
            ? [new Request(key)]
            : [],
      ),
      put: vi.fn(async (key: string, response: Response) => {
        entries.set(key, response.clone());
      }),
      delete: vi.fn(async (key: string) => entries.delete(key)),
    };
  }
  const stores = new Map<string, ReturnType<typeof create>>();
  const store = (name: string) => {
    let cache = stores.get(name);
    if (!cache) {
      cache = create();
      stores.set(name, cache);
    }
    return cache;
  };
  vi.stubGlobal("caches", { open: vi.fn(async (name: string) => store(name)) });
  return Object.assign((name: string) => store(cacheName(name)), {
    keepOnly(...names: string[]) {
      const keep = new Set(names.map(cacheName));
      for (const [name, cache] of stores) if (!keep.has(name)) cache.entries.clear();
    },
  });
}
