const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRIES_PER_POLL = 32;

type Scheduled<T> = T & { delay: number; retryAt: number };

/**
 * Each poll takes the first eligible items in queue order. A successful
 * retry needs no further work. A failed one goes to the back of the queue.
 * The cursor saves only the remaining work, and no timers run between polls.
 */
export class RetryQueue<T> {
  private readonly ready = new Map<string, Scheduled<T>>();
  private readonly waiting: Map<string, Scheduled<T>>;

  constructor(
    readonly original: Scheduled<T>[],
    private readonly keyFor: (item: T) => string,
  ) {
    this.waiting = new Map(original.map((item) => [keyFor(item), item]));
    const now = Date.now();
    for (const [key, item] of this.waiting) {
      if (item.retryAt > now) continue;
      this.waiting.delete(key);
      this.ready.set(key, item);
      if (this.ready.size === MAX_RETRIES_PER_POLL) break;
    }
  }

  get due(): Iterable<T> {
    return this.ready.values();
  }

  /** A new hint for this key can wait for the scheduled retry. */
  isWaiting(key: string) {
    return this.waiting.has(key);
  }

  get remaining() {
    return [...this.waiting.values()];
  }

  postpone(item: T) {
    const key = this.keyFor(item);
    if (this.waiting.has(key)) return;
    const previous = this.ready.get(key);
    const delay = previous
      ? Math.min(previous.delay * 2, MAX_RETRY_MS)
      : INITIAL_RETRY_MS;
    this.waiting.set(key, { ...item, delay, retryAt: Date.now() + delay });
  }
}
