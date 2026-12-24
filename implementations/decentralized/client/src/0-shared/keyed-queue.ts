/**
 * Run tasks for each key in the order they arrive. Tasks for different
 * keys can run concurrently. A failed task releases the next one too.
 */
export class KeyedQueue<Key> {
  private readonly last = new Map<Key, Promise<void>>();
  private closed = false;

  /** Return the task's result, or undefined if the queue closed before it started. */
  async run<T>(key: Key, task: () => Promise<T>) {
    if (this.closed) return;
    const previous = this.last.get(key);
    const { promise: done, resolve } = Promise.withResolvers<void>();
    this.last.set(key, done);

    await previous;
    try {
      if (this.closed) return;
      return await task();
    } finally {
      resolve();
      if (this.last.get(key) === done) this.last.delete(key);
    }
  }

  /** Skip outstanding work that hasn't started. Running tasks can finish. */
  close() {
    this.closed = true;
  }
}
