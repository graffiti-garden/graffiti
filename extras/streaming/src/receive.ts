import type { Graffiti, GraffitiReadOptions } from "@graffiti-garden/api";
import { Group, Origin, Time, type Track } from "@moq/net";
import { prepareAudio } from "./audio.js";
import { abortable, broadcastName, bufferMs, maxObjectSize } from "./common.js";
import { frameSchema, sourceSchema, trackNames, type Frame, type FrameObject, type Announcement } from "./schema.js";
import { poll } from "./poll.js";
import { createOutput } from "./output.js";

export interface ReceivedStream {
  /** Native audio/video tracks. Playback, muting and recording belong to the application. */
  stream: MediaStream;
  /** Resolves on stop or source expiry; rejects on reception failure. */
  done: Promise<void>;
  stop(): Promise<void>;
}

/** Internal entry point: obtain receivers through discoverStreams results. */
export async function receiveStream(
  graffiti: Graffiti, source: Announcement, options: GraffitiReadOptions & { signal?: AbortSignal },
): Promise<ReceivedStream> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  signal.throwIfAborted();
  if (source.value.liveStream.expires <= Date.now()) throw new Error("This stream is no longer live");
  if (source.value.liveStream.audio) await abortable(prepareAudio(), signal);
  signal.throwIfAborted();
  const origin = new Origin.Producer();
  const broadcast = origin.createBroadcast(broadcastName);
  const receivers = new Map(trackNames(source.value.liveStream).map(name => [name, new TrackReceiver(
    broadcast.createTrack(name, { timescale: Time.Timescale.MICRO, maxAge: Time.Milli(name === "catalog.json" ? 0 : bufferMs) }),
  )]));
  broadcast.announce();
  let output: ReturnType<typeof createOutput>;
  try { output = createOutput(origin, source.value.liveStream); }
  catch (error) {
    for (const receiver of receivers.values()) receiver.close();
    broadcast.close(); origin.close(); throw error;
  }
  let expires = source.value.liveStream.expires;
  async function describe(object: Announcement) {
    const description = object.value.liveStream;
    expires = Math.max(expires, description.expires);
    await receivers.get("catalog.json")!.receive({
      ...description.catalog, frame: 0, timestamp: 0,
    });
  }
  const done = (async () => {
    try {
      await describe(source);
      const schema = { anyOf: [sourceSchema(source), frameSchema(source)] } as const;
      for await (const entry of poll(graffiti, source.channels, schema, { ...options, maxSize: maxObjectSize }, signal)) {
        if (entry?.error) console.warn("Stream discovery:", entry.error);
        else if (entry && !entry.tombstone) {
          // Both forms are validated by the combined wire schema above.
          if ("liveStream" in entry.object.value) await describe(entry.object as Announcement);
          else {
            const frame = (entry.object as FrameObject).value.moq;
            if (frame.expires > Date.now()) await receivers.get(frame.track)?.receive(frame);
          }
        }
        // A renewal received at the deadline still keeps this receiver alive.
        if (Date.now() >= expires) return;
      }
    } catch (error) {
      if (!signal.aborted || error !== signal.reason) throw error;
    } finally {
      output.close();
      for (const receiver of receivers.values()) receiver.close();
      broadcast.close();
      origin.close();
    }
  })();
  void done.catch(() => {});
  try {
    // Return real tracks, not an empty audio stream. This waits for setup, not playback.
    await abortable(Promise.race([output.ready, done.then(() => { throw new Error("The stream ended during setup"); })]), signal);
    signal.throwIfAborted();
    return { stream: output.stream, done, async stop() { controller.abort(); await done; } };
  } catch (error) {
    controller.abort();
    await done.catch(() => {});
    throw error;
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
