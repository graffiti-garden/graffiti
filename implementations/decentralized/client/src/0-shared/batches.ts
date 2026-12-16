/**
 * Read the messages already available, up to a limit. Once the first one
 * arrives, a slower next page belongs to the next batch. Keep its pending
 * read so we never skip an arrival or issue two reads for the same position.
 */
export class Batches<T> {
  private pending?: Promise<IteratorResult<T, { cursor: string }>>;

  constructor(
    private readonly stream: AsyncGenerator<T, { cursor: string }>,
    private readonly limit: number,
  ) {}

  async read() {
    const items: T[] = [];
    const first = await (this.pending ?? this.stream.next());
    this.pending = undefined;
    if (first.done) return { items, cursor: first.value.cursor };
    items.push(first.value);
    if (this.limit > 1) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 0);
      });
      try {
        while (items.length < this.limit) {
          this.pending = this.stream.next();
          const next = await Promise.race([this.pending, tick]);
          if (!next) break;
          this.pending = undefined;
          if (next.done) return { items, cursor: next.value.cursor };
          items.push(next.value);
        }
      } finally {
        clearTimeout(timer);
      }
    }
    return { items };
  }

  async close() {
    const closing = this.stream.return({ cursor: "" });
    // Async generators queue return() behind an outstanding next(). Closing
    // the consumer need not wait for a network request already in flight.
    if (this.pending) void closing.catch(() => {});
    else await closing;
  }
}
