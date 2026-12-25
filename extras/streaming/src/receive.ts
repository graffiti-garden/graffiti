import type { Graffiti, GraffitiReadOptions } from "@graffiti-garden/api";
import { Group, Origin, Time, type Track } from "@moq/net";
import { prepareAudio } from "./audio.js";
import { abortable, broadcastName, bufferMs, maxObjectSize } from "./common.js";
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
  const controller = new AbortController();
  const { signal } = controller;
  const ready = Promise.withResolvers<MediaStream>();
  const done = receive(graffiti, lease, options, signal, ready.resolve).catch(error => {
    if (!signal.aborted || error !== signal.reason) throw error;
  });
  // Settle a still-pending stream if reception ends before the tracks are ready.
  // Callers can safely observe either promise independently.
  void done.then(
    () => ready.reject(signal.reason ?? new Error("The stream ended during setup")),
    ready.reject,
  );
  void ready.promise.catch(() => {});
  return {
    stream: ready.promise,
    done,
    stop() { controller.abort(); return done; },
  };
}

async function receive(
  graffiti: Graffiti, lease: Lease, options: GraffitiReadOptions,
  signal: AbortSignal, onReady: (stream: MediaStream) => void,
) {
  const source = lease.announcement;
  if (lease.expired()) throw new Error("This stream is no longer live");
  if (source.value.liveStream.audio) await abortable(prepareAudio(), signal);
  signal.throwIfAborted();
  const origin = new Origin.Producer();
  const broadcast = origin.createBroadcast(broadcastName);
  const receivers = new Map<string, TrackReceiver>();
  async function describe(object: Announcement) {
    const description = object.value.liveStream;
    await receivers.get("catalog.json")!.receive({
      ...description.catalog, frame: 0, timestamp: 0,
    });
  }
  let output: ReturnType<typeof createOutput> | undefined;
  try {
    for (const name of trackNames(source.value.liveStream)) {
      const track = broadcast.createTrack(name, {
        timescale: Time.Timescale.MICRO, maxAge: Time.Milli(name === "catalog.json" ? 0 : bufferMs),
      });
      receivers.set(name, new TrackReceiver(track));
    }
    broadcast.announce();
    output = createOutput(origin, source.value.liveStream);
    await describe(source);
    const { stream, ready } = output;
    void ready.then(() => { if (!signal.aborted) onReady(stream); });
    const schema = { anyOf: [sourceSchema(source), frameSchema(source)] } as const;
    for await (const entry of poll(graffiti, source.channels, schema, { ...options, maxSize: maxObjectSize }, signal)) {
      if (entry?.error) console.warn("Stream discovery:", entry.error);
      else if (entry && !entry.tombstone) {
        // Both forms are validated by the combined wire schema above.
        if ("liveStream" in entry.object.value) {
          const renewed = lease.renew(entry.object as Announcement);
          if (renewed !== lease) {
            lease = renewed;
            await describe(lease.announcement);
          }
        } else {
          const frame = (entry.object as FrameObject).value.moq;
          if (!lease.expired(frame)) await receivers.get(frame.track)?.receive(frame);
        }
      }
      // A renewal received at the deadline still keeps this receiver alive.
      if (lease.expired()) return;
    }
  } finally {
    output?.close();
    for (const receiver of receivers.values()) receiver.close();
    broadcast.close();
    origin.close();
  }
}

/** Reassemble unordered discovery results without holding up other tracks. */
class TrackReceiver {
  private group?: Group.Producer;
  private next = 0;
  private pending = new Map<number, Pick<Frame, "group" | "frame" | "timestamp" | "payload">>();

  constructor(private track: Track.Producer) {}

  async receive(frame: Pick<Frame, "group" | "frame" | "timestamp" | "payload">) {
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
