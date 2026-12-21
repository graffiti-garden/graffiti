/**
 * Run tasks for each key in the order they arrive. Tasks for different
 * keys can run concurrently. A failed task releases the next one too.
 */
export class KeyedQueue<Key> {
  private readonly last = new Map<Key, { done: Promise<void>; coalesce: boolean }>();
  private closed = false;

  /**
   * Return the task's result, or undefined if skipped.
   *
   * Set `coalesce` for consecutive tasks that do the same work. Skip the
   * new task only if the previous one also opted in and hasn't started yet.
   */
  async run<T>(key: Key, task: () => Promise<T>, { coalesce = false } = {}) {
    if (this.closed) return;
    const previous = this.last.get(key);
    if (coalesce && previous?.coalesce) return;

    const { promise, resolve } = Promise.withResolvers<void>();
    const current = { done: promise, coalesce };
    this.last.set(key, current);
    await previous?.done;
    try {
      if (this.closed) return;
      current.coalesce = false;
      return await task();
    } finally {
      resolve();
      if (this.last.get(key) === current) this.last.delete(key);
    }
  }

  /** Skip outstanding work that hasn't started. Running tasks can finish. */
  close() {
    this.closed = true;
  }
}
