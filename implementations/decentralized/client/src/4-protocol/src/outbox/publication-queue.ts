/**
 * One schedule for pending URLs, with at most four active writes. Canceling a
 * URL removes its work entirely, even when every slot is occupied.
 */
export class PublicationQueue {
  private readonly pending = new Map<string, number>();
  private active = 0;
  private timer?: { due: number; handle: ReturnType<typeof setTimeout> };
  private hiddenAt?: number;
  private hiddenDuration = 0;

  constructor(private publish: (url: string) => Promise<void>) {}

  private readonly visibilityChanged = () => {
    if (document.hidden) this.hiddenAt ??= Date.now();
    else if (this.hiddenAt !== undefined) {
      this.hiddenDuration += Date.now() - this.hiddenAt;
      this.hiddenAt = undefined;
    }
    clearTimeout(this.timer?.handle);
    this.timer = undefined;
    this.wake();
  };

  // Only visible time consumes the running page's grace period. Cache Storage
  // keeps wall-clock deadlines so reopening still recovers pending writes.
  now = () => (this.hiddenAt ?? Date.now()) - this.hiddenDuration;

  deadline(due: number) {
    return this.now() + due - Date.now();
  }

  has(url: string) {
    return this.pending.has(url);
  }

  add(url: string, due: number) {
    if (!this.pending.size && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.visibilityChanged);
      this.visibilityChanged();
    }
    due = this.deadline(due);
    this.pending.set(url, due);
    this.wake(due);
  }

  remove(url: string) {
    if (!this.pending.delete(url)) return;
    if (!this.pending.size) {
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", this.visibilityChanged);
      this.hiddenAt = undefined;
      this.hiddenDuration = 0;
      clearTimeout(this.timer?.handle);
      this.timer = undefined;
    }
  }

  private wake(due = this.now()) {
    if (
      this.hiddenAt !== undefined ||
      this.active === 4 ||
      !this.pending.size ||
      (this.timer && this.timer.due <= due)
    )
      return;
    clearTimeout(this.timer?.handle);
    this.timer = {
      due,
      handle: setTimeout(
        () => {
          this.timer = undefined;
          this.run();
        },
        Math.max(0, due - this.now()),
      ),
    };
  }

  private run() {
    let next = Infinity;
    for (const [url, due] of this.pending) {
      if (this.active === 4) break;
      if (due > this.now()) {
        next = Math.min(next, due);
        continue;
      }
      this.remove(url);
      this.active++;
      void this.publish(url)
        .catch((error) => {
          // Publication normally saves its retry deadline. Also retry failures
          // before it starts, such as timing out while acquiring a URL lock.
          if (!this.pending.has(url)) this.add(url, Date.now() + 5000);
          console.error("Graffiti background publication failed", error);
        })
        .finally(() => {
          this.active--;
          this.wake();
        });
    }
    if (next !== Infinity) this.wake(next);
  }
}
