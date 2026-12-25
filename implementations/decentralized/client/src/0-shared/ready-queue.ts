/**
 * Completed work from concurrent producers, in the order it finished.
 * Only one consumer waits for the next result.
 */
export class ReadyQueue<T> {
  private readonly items: T[] = [];
  private wake?: () => void;

  get length() {
    return this.items.length;
  }

  push(item: T) {
    this.items.push(item);
    this.wake?.();
    this.wake = undefined;
  }

  async shift() {
    if (!this.items.length)
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    return this.items.shift()!;
  }
}
