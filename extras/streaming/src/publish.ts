import { cloneGraffitiData } from "@graffiti-garden/api/utilities";
import type { Graffiti, GraffitiPostObject, GraffitiSession, JSONSchema } from "@graffiti-garden/api";
import { Origin, Time } from "@moq/net";
import * as Publish from "@moq/publish";
import { Effect, Signal } from "@moq/signals";
import { prepareAudio } from "./audio.js";
import { abortable, broadcastName, defined, remove, objectLifetimeMs, announceIntervalMs, bufferMs, pause } from "./common.js";
import { publicationExpiry } from "./presence.js";
import { type Catalog, trackNames } from "./schema.js";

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
  const controller = new AbortController();
  const done = publish(graffiti, stream, object, session, id, controller);
  void done.catch(() => {});
  return {
    id: JSON.stringify([session.actor, id]),
    done,
    stop() { controller.abort(); return done; },
  };
}

async function publish(
  graffiti: Graffiti, stream: MediaStream, object: GraffitiPostObject<{}>, session: GraffitiSession,
  id: string, controller: AbortController,
) {
  const { signal } = controller;
  const { value, channels, allowed } = cloneGraffitiData(object);
  if ("liveStream" in value) throw new TypeError("liveStream is reserved for stream metadata");
  const videoTrack = stream.getVideoTracks().find(track => track.readyState === "live");
  const audioTrack = stream.getAudioTracks().find(track => track.readyState === "live");
  if (!videoTrack && !audioTrack) throw new TypeError("The stream has no live audio or video tracks");
  const tracks = [videoTrack, audioTrack].filter(track => track !== undefined);
  const checkTracks = () => {
    if (tracks.some(track => track.readyState === "ended")) controller.abort();
  };
  const description = {
    format: "moq-hang/2",
    id,
    audio: !!audioTrack,
    video: !!videoTrack,
  } as const;

  const resources: { close(): void }[] = [];
  const close = () => { while (resources.length) resources.pop()!.close(); };
  const pendingDeletes = new Set<Promise<void>>();
  let failure: { error: unknown } | undefined;
  function fail(error: unknown) {
    failure ??= { error };
    controller.abort();
  }
  const latestCatalog = new Signal<Catalog | undefined>(undefined);
  let broadcast: Publish.Broadcast;
  try {
    // The catalog describes a fixed set of tracks. If a selected track ends,
    // end this publication without stopping the caller's other tracks.
    const end = () => controller.abort();
    for (const track of tracks) track.addEventListener("ended", end);
    // Calling track.stop() sets readyState without firing "ended". Check even
    // while waiting for an encoder's first catalog or a blocked storage write.
    const monitor = setInterval(checkTracks, announceIntervalMs);
    resources.push({ close() {
      clearInterval(monitor);
      for (const track of tracks) track.removeEventListener("ended", end);
    } });

    const origin = new Origin.Producer();
    resources.push(origin);
    const video = videoTrack && new Publish.Video.Capture({ source: videoTrack as Publish.Video.StreamTrack });
    if (video) resources.push(video);
    // Start the capture context while still handling the application's gesture.
    const audio = audioTrack && new Publish.Audio.Capture({ source: audioTrack as Publish.Audio.StreamTrack, channelCount: 1 });
    if (audio) {
      resources.push(audio);
      await abortable(prepareAudio(), signal);
      signal.throwIfAborted();
    }
    broadcast = new Publish.Broadcast({
      origin, name: broadcastName, display: video?.out.display, maxAge: Time.Milli(bufferMs), announce: false,
    });
    resources.push(broadcast);
    // Broadcast's default catalogs retain every revision. Serve just the latest
    // through its public catalog API; Graffiti handles the announcement itself.
    const net = await defined(broadcast.net, signal);
    signal.throwIfAborted();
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
    if (signal.aborted && error === signal.reason) return;
    throw error;
  }
  // Stop capture/encoding promptly even if an accepted Graffiti write is still
  // finishing. The tasks below still account for that write before cleanup.
  signal.addEventListener("abort", close, { once: true });

  async function post(value: GraffitiPostObject<{}>["value"]) {
    checkTracks();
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
        signal.throwIfAborted();
        if (!frame) throw new Error(`The ${name} encoder ended`);
        const payload = new Blob([frame.payload as Uint8Array<ArrayBuffer>]);
        if (name === "catalog.json") {
          // Keep one codec catalog in memory and repeat it in announcements for late joins.
          latestCatalog.set({ group: frame.group, payload });
        } else {
          await post({ moq: {
            stream: description.id, track: name, group: frame.group, frame: frame.frame,
            timestamp: frame.timestamp.asMicros(), payload, expires: publicationExpiry(),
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
        ...description, catalog, expires: publicationExpiry(),
      } });
      await pause(announceIntervalMs, signal);
    }
  }

  // Let in-flight posts finish so their deletions are included in cleanup.
  // Only our own cancellation is expected. In particular a pending post may
  // reject after stop() with an unrelated error, including a storage AbortError.
  const tasks = [...trackNames(description).map(forward), announce()].map(task => task.catch(error => {
    if (!signal.aborted || error !== signal.reason) fail(error);
  }));
  await Promise.all(tasks);
  signal.removeEventListener("abort", close);
  close();
  await Promise.all(pendingDeletes);
  if (failure) throw failure.error;
}
