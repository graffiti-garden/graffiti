import { cloneGraffitiData } from "@graffiti-garden/api/utilities";
import type { Graffiti, GraffitiPostObject, GraffitiSession, JSONSchema } from "@graffiti-garden/api";
import { Origin, Time } from "@moq/net";
import * as Publish from "@moq/publish";
import { Effect, Signal } from "@moq/signals";
import { prepareAudio } from "./audio.js";
import { abortable, broadcastName, defined, remove, objectLifetimeMs, announceIntervalMs, presenceMs, bufferMs, pause } from "./common.js";
import { type Catalog, trackNames } from "./schema.js";

export type PostStreamOptions<Schema extends JSONSchema = {}> = GraffitiPostObject<Schema> & { signal?: AbortSignal };

export interface PostedStream {
  /** Stable logical identity, also returned by discoverStreams. It is not an object URL. */
  id: string;
  /** Resolves after stopping and cleanup; rejects if publication fails. */
  done: Promise<void>;
  stop(): Promise<void>;
}

/**
 * Publish live audio/video through ordinary Graffiti objects. MoQ owns capture,
 * codecs and framing; each encoded frame is posted as soon as it is available.
 * The caller owns the input MediaStream and remains responsible for stopping it.
 */
export async function postStream<Schema extends JSONSchema = {}>(
  graffiti: Graffiti,
  stream: MediaStream,
  options: PostStreamOptions<Schema>,
  session: GraffitiSession,
): Promise<PostedStream> {
  const { value, channels, allowed } = cloneGraffitiData({ value: options.value, channels: options.channels, allowed: options.allowed });
  if ("liveStream" in value) throw new TypeError("liveStream is reserved for stream metadata");
  const description = {
    format: "moq-hang/2",
    id: crypto.randomUUID(),
    audio: !!stream.getAudioTracks().length,
    video: !!stream.getVideoTracks().length,
  } as const;
  const id = JSON.stringify([session.actor, description.id]);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  signal.throwIfAborted();
  const videoTrack = stream.getVideoTracks()[0];
  const audioTrack = stream.getAudioTracks()[0];
  if (!videoTrack && !audioTrack) throw new TypeError("The stream has no audio or video tracks");

  const resources: { close(): void }[] = [];
  const close = () => { while (resources.length) resources.pop()!.close(); };
  const pendingDeletes = new Set<Promise<void>>();
  let failure: unknown;
  function fail(error: unknown) {
    failure ??= error;
    controller.abort();
  }
  const latestCatalog = new Signal<Catalog | undefined>(undefined);
  let broadcast: Publish.Broadcast;
  try {
    const origin = new Origin.Producer();
    resources.push(origin);
    const video = videoTrack && new Publish.Video.Capture({ source: videoTrack as Publish.Video.StreamTrack });
    if (video) resources.push(video);
    // Start the capture context while still handling the application's gesture.
    const audio = audioTrack && new Publish.Audio.Capture({ source: audioTrack as Publish.Audio.StreamTrack, channelCount: 1 });
    if (audio) {
      resources.push(audio);
      await abortable(prepareAudio(), signal);
    }
    broadcast = new Publish.Broadcast({
      origin, name: broadcastName, display: video?.out.display, maxAge: Time.Milli(bufferMs), announce: false,
    });
    resources.push(broadcast);
    // Broadcast's default catalogs retain every revision. Serve just the latest
    // through its public catalog API; Graffiti handles the announcement itself.
    const net = await defined(broadcast.net, signal);
    const catalog = new Effect();
    resources.push(catalog);
    broadcast.catalog.serve(net.createTrack("catalog.json", { maxAge: Time.Milli(0) }), catalog);
    const encoders = [];
    if (video) {
      const encoder = new Publish.Video.Encoder("video", {
        broadcast, capture: video,
        config: { codec: "avc1.42", maxBitrate: 600_000, keyframeInterval: Time.Milli(500) },
      });
      resources.push(encoder);
      encoders.push(encoder);
    }
    if (audio) {
      const encoder = new Publish.Audio.Encoder("audio", {
        broadcast, capture: audio, codec: { mime: "opus", bitrate: 32_000, frameDuration: Time.Milli(20) },
      });
      resources.push(encoder);
      encoders.push(encoder);
    }
    // Registration/configuration is asynchronous. Subscribe only after the
    // encoders have installed their tracks; an earlier subscription can stall.
    await Promise.all(encoders.map(encoder => defined(encoder.out.catalog, signal)));
    signal.throwIfAborted();
  } catch (error) {
    close();
    throw error;
  }
  // Stop capture/encoding promptly even if an accepted Graffiti write is still
  // finishing. The tasks below still account for that write before cleanup.
  signal.addEventListener("abort", close, { once: true });

  async function post(value: GraffitiPostObject<{}>["value"]) {
    signal.throwIfAborted();
    const object = await graffiti.post({ value, channels, allowed }, session);
    // Schedule each deletion independently: one slow delete must not delay the rest.
    const deletion = (async () => {
      try { await pause(objectLifetimeMs, signal); }
      catch { /* Stopping skips the remaining delay, but still deletes the object. */ }
      await remove(graffiti, object.url, session);
    })().catch(fail).finally(() => pendingDeletes.delete(deletion));
    pendingDeletes.add(deletion);
    if (pendingDeletes.size > 1024) throw new Error("Stream cleanup is falling behind");
  }

  async function forward(name: string) {
    const net = await defined(broadcast.net, signal);
    const subscription = net.track(name).subscribe({ maxAge: Time.Milli(250) }).ordered();
    try {
      while (true) {
        const frame = await abortable(subscription.readFrame(), signal);
        if (!frame) throw new Error(`The ${name} encoder ended`);
        const payload = new Blob([frame.payload as Uint8Array<ArrayBuffer>]);
        if (name === "catalog.json") {
          // Keep one codec catalog in memory and repeat it in announcements for late joins.
          latestCatalog.set({ group: frame.group, payload });
        } else {
          await post({ moq: {
            stream: description.id, track: name, group: frame.group, frame: frame.frame,
            timestamp: frame.timestamp.asMicros(), payload, expires: Date.now() + presenceMs,
          } });
        }
      }
    } finally { subscription.close(); }
  }

  async function announce() {
    while (true) {
      // Every announcement is sufficient to configure a new receiver.
      const catalog = await defined(latestCatalog, signal);
      await post({ ...value, liveStream: {
        ...description, catalog, expires: Date.now() + presenceMs,
      } });
      await pause(announceIntervalMs, signal);
    }
  }

  // Let in-flight posts finish so their deletions are included in cleanup.
  // A source AbortError is still a failure, not a stop().
  const tasks = [...trackNames(description).map(forward), announce()].map(task => task.catch(error => {
    if (!signal.aborted) fail(error);
  }));
  const done = (async () => {
    await Promise.all(tasks);
    signal.removeEventListener("abort", close);
    close();
    await Promise.all(pendingDeletes);
    if (failure) throw failure;
  })();
  void done.catch(() => {});
  return { id, done, async stop() { controller.abort(); await done; } };
}
