import type { Graffiti, GraffitiReadOptions } from "@graffiti-garden/api";
import { Group, Origin, Time, type Track } from "@moq/net";
import type { Effect } from "@moq/signals";
import { prepareAudio } from "./audio.js";
import { broadcastName, bufferMs, maxObjectSize, Resources, start } from "./common.js";
import { frameSchema, sourceSchema, trackNames, type Frame, type FrameObject, type Announcement } from "./schema.js";
import { poll } from "./poll.js";
import type { Lease } from "./presence.js";
import { createOutput } from "./output.js";

export interface ReceivedStream {
  /** Resolves with native tracks when ready. Stopping before then rejects with AbortError. */
  stream: Promise<MediaStream>;
  /** Resolves after stop or source expiry. Rejects if setup or reception fails. */
  done: Promise<void>;
  /** Stop at any time, including during setup, and wait for cleanup. */
  stop(): Promise<void>;
}

/** Internal entry point: obtain receivers through discoverStreams results. */
export function receiveStream(
  graffiti: Graffiti, lease: Lease, options: GraffitiReadOptions,
): ReceivedStream {
  const ready = Promise.withResolvers<MediaStream>();
  const receiver = start(async lifetime => {
    await receive(graffiti, lease, options, lifetime, ready.resolve);
    // Settle a still-pending stream if reception ends during setup.
    ready.reject(lifetime.abort.reason ?? new Error("The stream ended during setup"));
  });
  void receiver.done.catch(ready.reject);
  void ready.promise.catch(() => {});
  return { stream: ready.promise, ...receiver };
}

async function receive(
  graffiti: Graffiti, lease: Lease, options: GraffitiReadOptions,
  lifetime: Effect, onReady: (stream: MediaStream) => void,
) {
  const source = lease.announcement;
  if (lease.expired()) throw new Error("This stream is no longer live");
  if (source.value.liveStream.audio) await lifetime.race(prepareAudio());
  if (lifetime.abort.aborted) return;
  const resources = new Resources();
  try {
    const origin = resources.use(new Origin.Producer());
    const broadcast = resources.use(origin.createBroadcast(broadcastName));
    const receivers = new Map<string, TrackReceiver>();
    for (const name of trackNames(source.value.liveStream)) {
      const track = broadcast.createTrack(name, {
        timescale: Time.Timescale.MICRO, maxAge: Time.Milli(name === "catalog.json" ? 0 : bufferMs),
      });
      receivers.set(name, resources.use(new TrackReceiver(track)));
    }
    // Subscribe before feeding the first catalog, or playback can stall until a later revision.
    broadcast.announce();
    const output = createOutput(origin, source.value.liveStream, resources);
    const describe = () => receivers.get("catalog.json")!.receive({
      ...lease.announcement.value.liveStream.catalog, frame: 0, timestamp: 0,
    });
    await describe();
    void output.then(stream => { if (!lifetime.abort.aborted) onReady(stream); });
    const schema = { anyOf: [sourceSchema(source), frameSchema(source)] } as const;
    for await (const entry of poll(graffiti, source.channels, schema, { ...options, maxSize: maxObjectSize }, lifetime)) {
      if (entry?.error) console.warn("Stream discovery:", entry.error);
      else if (entry && !entry.tombstone) {
        // Both forms are validated by the combined wire schema above.
        if ("liveStream" in entry.object.value) {
          const previous = lease;
          lease = lease.renew(entry.object as Announcement);
          if (lease !== previous) await describe();
        } else {
          const frame = (entry.object as FrameObject).value.moq;
          if (!lease.expired(frame)) await receivers.get(frame.track)?.receive(frame);
        }
      }
      // A renewal received at the deadline still keeps this receiver alive.
      if (lease.expired()) return;
    }
  } finally {
    resources.close();
  }
}

type Packet = Pick<Frame, "group" | "frame" | "timestamp" | "payload">;

/** Reassemble unordered discovery results without holding up other tracks. */
class TrackReceiver {
  private group?: Group.Producer;
  private next = 0;
  private pending = new Map<number, Packet>();

  constructor(private track: Track.Producer) {}

  async receive(frame: Packet) {
    if (this.group && frame.group < this.group.sequence) return;
    if (!this.group || frame.group > this.group.sequence) {
      this.group?.close();
      this.group = new Group.Producer(frame.group);
      this.track.writeGroup(this.group);
      this.pending.clear();
      this.next = 0;
    }
    if (frame.frame < this.next) return;
    if (frame.payload.size > 2 * 1024 * 1024) throw new Error("Stream frame is too large");
    this.pending.set(frame.frame, frame);
    // Missing frames wait only within this group; a new keyframe starts afresh.
    // Bound memory even if an author advertises frames that never arrive.
    let bytes = 0;
    for (const pending of this.pending.values()) bytes += pending.payload.size;
    if (bytes > 8 * 1024 * 1024) throw new Error("Stream group is too large");
    while (this.pending.has(this.next)) {
      const ready = this.pending.get(this.next)!;
      this.group.writeFrame({ payload: new Uint8Array(await ready.payload.arrayBuffer()), timestamp: Time.Timestamp.fromMicros(ready.timestamp) });
      this.pending.delete(this.next++);
    }
    if (this.track.name !== "video" && this.next) this.group.close();
  }

  close() {
    this.pending.clear();
    this.group?.close();
    this.track.close();
  }
}
