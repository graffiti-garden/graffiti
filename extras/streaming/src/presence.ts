import { presenceMs } from "./common.js";
import type { Announcement, Frame } from "./schema.js";

// Keep the existing wire timestamps, but use a monotonic source so a clock
// adjustment halfway through a call cannot rewind a publisher's renewals.
export function publicationExpiry() {
  return Math.floor(performance.timeOrigin + performance.now()) + presenceMs;
}

/** A receiver takes its own snapshot of the last renewal at the time it starts. */
export class Lease {
  readonly receivedAt = performance.now();
  constructor(readonly announcement: Announcement) {}

  renew(announcement: Announcement) {
    // A repeated discovery page or late announcement cannot extend the lease.
    return announcement.value.liveStream.expires > this.announcement.value.liveStream.expires
      ? new Lease(announcement) : this;
  }

  expired(frame?: Frame) {
    // Compare only times measured by the same device. A frame sent 100 ms
    // before this announcement is already 100 ms old when we observe it.
    const offset = frame ? frame.expires - this.announcement.value.liveStream.expires : 0;
    return performance.now() - this.receivedAt >= presenceMs + offset;
  }
}
