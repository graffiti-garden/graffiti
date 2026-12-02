/**
 * One schedule for pending URLs, with at most four active uploads. Canceling a
 * URL removes its work entirely, even when every upload slot is occupied.
 */
export class PublicationQueue {
  private pending = new Map<string, { actor: string; due: number }>();
  private active = 0;
  private timer?: { due: number; handle: ReturnType<typeof setTimeout> };

  constructor(private publish: (url: string, actor: string) => Promise<void>) {}

  add(url: string, actor: string, due: number) {
    this.pending.set(url, { actor, due });
    this.wake(due);
  }

  remove(url: string) {
    this.pending.delete(url);
    if (!this.pending.size) {
      clearTimeout(this.timer?.handle);
      this.timer = undefined;
    }
  }

  private wake(due = Date.now()) {
    if (
      this.active === 4 ||
      !this.pending.size ||
      (this.timer && this.timer.due <= due)
    ) return;
    clearTimeout(this.timer?.handle);
    this.timer = {
      due,
      handle: setTimeout(() => {
        this.timer = undefined;
        this.run();
      }, Math.max(0, due - Date.now())),
    };
  }

  private run() {
    let next = Infinity;
    for (const [url, { actor, due }] of this.pending) {
      if (this.active === 4) break;
      if (due > Date.now()) {
        next = Math.min(next, due);
        continue;
      }
      this.pending.delete(url);
      this.active++;
      void this.publish(url, actor)
        .catch((error) => {
          // Publication normally saves its retry deadline. Also retry failures
          // before it starts, such as timing out while acquiring a URL lock.
          if (!this.pending.has(url)) this.add(url, actor, Date.now() + 5000);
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
