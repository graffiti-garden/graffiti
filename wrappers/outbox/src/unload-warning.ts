/** Ask before leaving for overdue writes and explicit flushes in progress. */
export class UnloadWarning {
  constructor(private now: () => number) {}

  // URLs carry their grace deadline; temporary tokens warn immediately.
  private readonly pending = new Map<string | symbol, number>();
  private readonly warn = (event: BeforeUnloadEvent) => {
    // Check at departure so throttled timers cannot postpone the warning.
    if (![...this.pending.values()].some((due) => due <= this.now())) return;
    event.preventDefault();
    // Older browsers also need returnValue. The browser supplies the wording.
    event.returnValue = "Pending Graffiti writes";
  };

  add(key: string | symbol, due = 0) {
    const empty = this.pending.size === 0;
    this.pending.set(key, due);
    if (empty && typeof window !== "undefined") {
      window.addEventListener("beforeunload", this.warn);
    }
  }

  remove(key: string | symbol) {
    this.pending.delete(key);
    if (!this.pending.size && typeof window !== "undefined") {
      window.removeEventListener("beforeunload", this.warn);
    }
  }

  async during<T>(work: () => Promise<T>): Promise<T> {
    const key = Symbol();
    this.add(key);
    try {
      return await work();
    } finally {
      this.remove(key);
    }
  }
}
