import { cloneGraffitiData } from "@graffiti-garden/api/utilities";
import type { Graffiti, GraffitiPostObject, GraffitiSession, JSONSchema } from "@graffiti-garden/api";
import { Origin, Time } from "@moq/net";
import * as Publish from "@moq/publish";
import { Effect, Signal } from "@moq/signals";
import { prepareAudio } from "./audio.js";
import {
  announceIntervalMs, broadcastName, bufferMs, defined, objectLifetimeMs, pause, Resources, start,
} from "./common.js";
import { publicationExpiry } from "./presence.js";
import { type Catalog, trackNames } from "./schema.js";

const keyframeMs = 500;

export interface PostedStream {
  /** Stable logical identity, also returned by discoverStreams. It is not an object URL. */
  id: string;
  /** Resolves after cleanup. Rejects if setup or publication fails. */
  done: Promise<void>;
  /** Stop at any time, including during setup, and wait for cleanup. */
  stop(): Promise<void>;
}

/**
 * Publish live audio/video through ordinary Graffiti objects. MoQ owns capture,
 * codecs and framing; each encoded frame is posted as soon as it is available.
 * Ending a selected track ends this publication. The caller owns the input
 * MediaStream and remains responsible for stopping its other tracks.
 */
export function postStream<Schema extends JSONSchema = {}>(
  graffiti: Graffiti,
  stream: MediaStream,
  object: GraffitiPostObject<Schema>,
  session: GraffitiSession,
): PostedStream {
  const id = crypto.randomUUID();
  return {
    id: JSON.stringify([session.actor, id]),
    ...start(lifetime => publish(graffiti, stream, object, session, id, lifetime)),
  };
}

// A still canvas or screen can stop producing frames. Keep one frame so the
// encoder can make a fresh keyframe for late viewers even during a pause.
async function captureVideo(track: MediaStreamTrack, resources: Resources, lifetime: Effect) {
  const input = resources.use(new Publish.Video.Capture({ source: track as Publish.Video.StreamTrack }));
  const source = await defined(input.out.frames, lifetime);
  if (!source || lifetime.abort.aborted) return;
  let last: VideoFrame | undefined;
  const release = () => { last?.close(); last = undefined; };
  lifetime.cleanup(release);
  const frames = source.subscribe(lifetime).pipeThrough(new TransformStream<VideoFrame, VideoFrame>({
    start(output) {
      lifetime.interval(() => {
        const timestamp = Math.round(performance.now() * 1000);
        if (last && track.enabled && !track.muted && timestamp - last.timestamp >= keyframeMs * 1000) {
          output.enqueue(new VideoFrame(last, { timestamp }));
        }
      }, keyframeMs);
    },
    transform(frame, output) {
      last?.close();
      last = frame.clone();
      output.enqueue(frame);
    },
    flush: release,
  }));
  return resources.use(new Publish.Video.Capture({ source: { frames, frameRate: track.getSettings().frameRate } }));
}

async function publish(
  graffiti: Graffiti, stream: MediaStream, object: GraffitiPostObject<{}>, session: GraffitiSession,
  id: string, lifetime: Effect,
) {
  const signal = lifetime.abort;
  const { value, channels, allowed } = cloneGraffitiData(object);
  if ("liveStream" in value) throw new TypeError("liveStream is reserved for stream metadata");
  const videoTrack = stream.getVideoTracks().find(track => track.readyState === "live");
  const audioTrack = stream.getAudioTracks().find(track => track.readyState === "live");
  if (!videoTrack && !audioTrack) throw new TypeError("The stream has no live audio or video tracks");
  if (videoTrack && !globalThis.VideoEncoder) throw new Error("Video publishing requires WebCodecs");
  const tracks = [videoTrack, audioTrack].filter(track => track !== undefined);
  const checkTracks = () => {
    if (tracks.some(track => track.readyState === "ended")) lifetime.close();
  };
  const description = {
    format: "moq-hang/2",
    id,
    audio: !!audioTrack,
    video: !!videoTrack,
  } as const;

  // Stop capture immediately, even when a Graffiti post is still in flight.
  const resources = new Resources();
  lifetime.cleanup(() => resources.close());
  // track.stop() can end a track silently, even before the first catalog.
  for (const track of tracks) lifetime.event(track, "ended", checkTracks);
  lifetime.interval(checkTracks, announceIntervalMs);

  const origin = resources.use(new Origin.Producer());
  // Start capture while still handling the application's gesture.
  const audio = audioTrack && resources.use(new Publish.Audio.Capture({ source: audioTrack as Publish.Audio.StreamTrack, channelCount: 1 }));
  const video = videoTrack && await captureVideo(videoTrack, resources, lifetime);
  if (audio) await lifetime.race(prepareAudio());
  if (signal.aborted) return;
  const broadcast = resources.use(new Publish.Broadcast({
    origin, name: broadcastName, display: video?.out.display, maxAge: Time.Milli(bufferMs), announce: false,
  }));
  const net = await defined(broadcast.net, lifetime);
  if (!net || signal.aborted) return;
  // Serve just the latest catalog so MoQ doesn't retain every revision.
  broadcast.catalog.serve(net.createTrack("catalog.json", { maxAge: Time.Milli(0) }), resources.use(new Effect()));
  const latestCatalog = new Signal<Catalog | undefined>(undefined);
  const encoders = [];
  if (video) encoders.push(resources.use(new Publish.Video.Encoder("video", {
    broadcast, capture: video,
    config: { codec: "avc1.42", maxBitrate: 600_000, keyframeInterval: Time.Milli(keyframeMs) },
  })));
  if (audio) encoders.push(resources.use(new Publish.Audio.Encoder("audio", {
    broadcast, capture: audio, codec: { mime: "opus", bitrate: 32_000, frameDuration: Time.Milli(20) },
  })));
  // MoQ may only log a codec failure. Bound the wait without delaying a ready encoder.
  const ready = await lifetime.race(
    Promise.all(encoders.map(encoder => defined(encoder.out.catalog, lifetime))),
    pause(5000, lifetime),
  );
  if (signal.aborted) return;
  if (!ready) throw new Error("Stream encoders did not start within five seconds");

  const pendingDeletes = new Set<Promise<void>>();
  let failure: { error: unknown } | undefined;
  function fail(error: unknown) {
    failure ??= { error };
    lifetime.close();
  }

  async function deleteLater(url: string) {
    // Stopping skips the delay, but still deletes the object.
    await pause(objectLifetimeMs, lifetime);
    try { await graffiti.delete(url, session); }
    catch (error) {
      if (!(error instanceof Error) || error.name !== "GraffitiErrorNotFound") throw error;
    }
  }

  async function post(value: GraffitiPostObject<{}>["value"]) {
    checkTracks();
    if (signal.aborted) return;
    const { url } = await graffiti.post({ value, channels, allowed }, session);
    // Schedule each deletion independently: one slow delete must not delay the rest.
    const deletion = deleteLater(url).catch(fail).finally(() => pendingDeletes.delete(deletion));
    pendingDeletes.add(deletion);
    if (pendingDeletes.size > 1024) throw new Error("Stream cleanup is falling behind");
  }

  const forward = async (name: string) => {
    const subscription = resources.use(net.track(name).subscribe({ maxAge: Time.Milli(250) }).ordered());
    while (!signal.aborted) {
      const frame = await lifetime.race(subscription.readFrame());
      if (signal.aborted) return;
      if (!frame) throw new Error(`The ${name} encoder ended`);
      const payload = new Blob([frame.payload as Uint8Array<ArrayBuffer>]);
      if (name === "catalog.json") {
        latestCatalog.set({ group: frame.group, payload });
      } else {
        await post({ moq: {
          stream: id, track: name, group: frame.group, frame: frame.frame,
          timestamp: frame.timestamp.asMicros(), payload, expires: publicationExpiry(),
        } });
      }
    }
  };

  async function announce() {
    // The first announcement and every renewal can bootstrap a new receiver.
    while (!signal.aborted) {
      const catalog = await defined(latestCatalog, lifetime);
      if (!catalog) return;
      await post({ ...value, liveStream: { ...description, catalog, expires: publicationExpiry() } });
      await pause(announceIntervalMs, lifetime);
    }
  }

  // A write can still fail after stop(). Account for it and its deletion.
  const tasks = [...trackNames(description).map(forward), announce()];
  await Promise.all(tasks.map(task => task.catch(fail)));
  await Promise.all(pendingDeletes);
  if (failure) throw failure.error;
}
