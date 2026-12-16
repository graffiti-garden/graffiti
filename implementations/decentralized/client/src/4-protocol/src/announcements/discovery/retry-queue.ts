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
  readonly due = new Map<string, Scheduled<T>>();
  readonly pending: Map<string, Scheduled<T>>;

  constructor(
    saved: Scheduled<T>[],
    private readonly keyFor: (item: T) => string,
  ) {
    this.pending = new Map(saved.map((item) => [keyFor(item), item]));
    const now = Date.now();
    for (const [key, item] of this.pending) {
      if (item.retryAt > now) continue;
      this.pending.delete(key);
      this.due.set(key, item);
      if (this.due.size === MAX_RETRIES_PER_POLL) break;
    }
  }

  postpone(item: T) {
    const key = this.keyFor(item);
    if (this.pending.has(key)) return;
    const previous = this.due.get(key);
    const delay = previous
      ? Math.min(previous.delay * 2, MAX_RETRY_MS)
      : INITIAL_RETRY_MS;
    this.pending.set(key, { ...item, delay, retryAt: Date.now() + delay });
  }
}
