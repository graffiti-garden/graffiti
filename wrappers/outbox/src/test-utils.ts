import { vi } from "vitest";

// Mock only browser Cache Storage. Graffiti operations use the real Local
// implementation, and locking uses Node's native Web Locks.
export function mockCacheStorage() {
  const stores = new Map<string, Map<string, Response>>();
  vi.stubGlobal("caches", {
    open: async (name: string) => {
      let entries = stores.get(name);
      if (!entries) stores.set(name, (entries = new Map()));
      const cache = entries;
      return {
        match: async (key: string) => cache.get(key)?.clone(),
        put: async (key: string, response: Response) => {
          cache.set(key, response.clone());
        },
        delete: async (key: string) => cache.delete(key),
        keys: async () => [...cache.keys()].map((key) => new Request(key)),
      };
    },
  });
}
