/** Ask before leaving while this page has writes awaiting completion. */
export class UnloadWarning {
  // URLs cover cached posts; temporary tokens cover calls still in progress,
  // including preparation before a post has a URL or has reached the cache.
  private readonly pending = new Set<string | symbol>();
  private readonly warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    // Older browsers also need returnValue. The browser supplies the wording.
    event.returnValue = "Pending Graffiti writes";
  };

  add(key: string | symbol) {
    const empty = this.pending.size === 0;
    this.pending.add(key);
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
