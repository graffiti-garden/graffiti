import { announceIntervalMs, presenceMs } from "./common.js";
import type { Announcement, Frame } from "./schema.js";

// Keep the existing wire timestamps, but use a monotonic source so a clock
// adjustment halfway through a call cannot rewind a publisher's renewals.
export function publicationExpiry() {
  return Math.floor(performance.timeOrigin + performance.now()) + presenceMs;
}

/** A receiver takes its own snapshot of the last renewal at the time it starts. */
export class Lease {
  private readonly receivedAt = performance.now();
  // Give a lone announcement three intervals to renew without delaying playback.
  constructor(readonly announcement: Announcement, private readonly timeoutMs = 3 * announceIntervalMs) {}

  renew(announcement: Announcement) {
    // A repeated discovery page or late announcement cannot extend the lease.
    return announcement.value.liveStream.expires > this.announcement.value.liveStream.expires
      ? new Lease(announcement, presenceMs) : this;
  }

  expired(frame?: Frame) {
    // Compare only times measured by the same device. A frame sent 100 ms
    // before this announcement is already 100 ms old when we observe it.
    const elapsed = performance.now() - this.receivedAt;
    if (!frame) return elapsed >= this.timeoutMs;
    return elapsed >= presenceMs + (frame.expires - this.announcement.value.liveStream.expires);
  }
}
