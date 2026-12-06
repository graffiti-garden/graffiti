import { encodeWithBlobs } from "@graffiti-garden/byte-strings";
import { decode } from "@ipld/dag-cbor";

/** Bound lock acquisition, but never interrupt work already holding the lock. */
export async function withLock<T>(
  name: string,
  work: () => Promise<T>,
  mode: LockMode = "exclusive",
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(
    () =>
      timeout.abort(
        new DOMException(
          "Timed out waiting for another tab's Graffiti storage lock",
          "TimeoutError",
        ),
      ),
    30_000,
  );
  try {
    return await navigator.locks.request(
      name,
      { mode, signal: timeout.signal },
      () => {
        // Discard the deadline immediately: frequent writes should not leave
        // thousands of unused timers alive until their deadlines.
        clearTimeout(timer);
        return work();
      },
    );
  } finally {
    clearTimeout(timer);
  }
}

/** CBOR keeps native byte strings in both writes and discovery history. */
export class OutboxCache<T> {
  private cache?: Promise<Cache>;

  constructor(readonly name: string) {}

  private open() {
    // Open lazily so unavailable storage rejects the operation that needs it.
    return (this.cache ??= caches.open(this.name));
  }

  // Cache requires HTTP-shaped keys. These URLs are never fetched.
  private url(key: string) {
    return `https://graffiti.invalid/?key=${encodeURIComponent(key)}`;
  }

  async keys(): Promise<string[]> {
    return (await (await this.open()).keys()).map(
      (request) => new URL(request.url).searchParams.get("key")!,
    );
  }

  async get(key: string): Promise<T | undefined> {
    const response = await (await this.open()).match(this.url(key));
    return response && decode<T>(await response.arrayBuffer());
  }

  async set(key: string, value: T): Promise<void> {
    const cache = await this.open();
    await cache.put(this.url(key), new Response(await encodeWithBlobs(value)));
  }

  async delete(key: string): Promise<void> {
    await (await this.open()).delete(this.url(key));
  }
}

/** Limit the number of Cache response bodies being decoded at once. */
export async function cacheBatch<T, R>(
  items: T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const values: R[] = [];
  for (let start = 0; start < items.length; start += 8) {
    values.push(
      ...(await Promise.all(items.slice(start, start + 8).map(work))),
    );
  }
  return values;
}
