import type { Graffiti, GraffitiPostObject, GraffitiSession, JSONSchema } from "@graffiti-garden/api";
import { cloneGraffitiData } from "@graffiti-garden/api/utilities";
import { sleep } from "@moq/clock";
import { Origin } from "@moq/net";
import * as Publish from "@moq/publish";
import { Signal } from "@moq/signals";
import { Lifetime, lifetimeMs, ms, name, requireAudio } from "./common.js";
import { format, streamId, type Header } from "./schema.js";

// Metadata can be omitted when the caller's schema accepts an empty value.
type StreamPost<T extends GraffitiPostObject<{}>> =
  | T
  | ({} extends T["value"] ? Pick<T, "channels" | "allowed"> & { value?: T["value"] } : never);

export interface PostedStream {
  /** Stable across frames, including when an actor publishes several streams. */
  id: string;
  /** Resolves after shutdown. Rejects on failure, including failed cleanup. */
  done: Promise<void>;
  /** Stop even during setup. Repeated calls wait for the same shutdown. */
  stop(): Promise<void>;
}

/**
 * Publish the first live track of each kind over Graffiti. Ending either
 * selected track ends the publication. The caller still owns the input.
 */
export function postStream<Schema extends JSONSchema = {}>(
  graffiti: Graffiti, input: MediaStream, object: StreamPost<GraffitiPostObject<Schema>>, session: GraffitiSession,
): PostedStream {
  const id = crypto.randomUUID();
  const life = new Lifetime();
  const done = publish().finally(() => life.close()).then(() => {
    if (life.error != null) throw life.error;
  });
  void done.catch(() => {}); // The caller may first await the result at stop().
  return { id: streamId(session.actor, id), done, stop: () => { life.close(); return done; } };

  async function publish() {
    const { channels, allowed, value = {} } = cloneGraffitiData(object);
    if ("moq" in value) throw new TypeError("value.moq is reserved for stream data");
    const audio = input.getAudioTracks().find(track => track.readyState === "live");
    const video = input.getVideoTracks().find(track => track.readyState === "live");
    if (!audio && !video) throw new TypeError("The stream has no live audio or video tracks");
    if (audio) requireAudio();
    if (video && !globalThis.VideoEncoder) throw new Error("Video publishing requires WebCodecs");

    // track.stop() can end a track without dispatching an ended event.
    function checkTracks() {
      if (audio?.readyState === "ended" || video?.readyState === "ended") life.close();
    }
    if (audio) life.event(audio, "ended", checkTracks);
    if (video) life.event(video, "ended", checkTracks);
    life.interval(checkTracks, ms(250));

    const origin = life.use(new Origin.Producer());
    const camera = video && life.use(new Publish.Video.Capture({ source: video as Publish.Video.StreamTrack }));
    const mic = audio && life.use(new Publish.Audio.Capture({ source: audio as Publish.Audio.StreamTrack, channelCount: 1 }));
    const broadcast = life.use(new Publish.Broadcast({ origin, name, display: camera?.out.display, maxAge: ms(lifetimeMs) }));
    const encoders = [];
    if (camera) encoders.push(life.use(new Publish.Video.Encoder("video", {
      broadcast, capture: camera, config: { maxBitrate: 600_000, join: ms(250) },
    })));
    if (mic) encoders.push(life.use(new Publish.Audio.Encoder("audio", {
      broadcast, capture: mic, config: { join: ms(20) },
    })));
    for (const encoder of encoders) life.watch(encoder.out.error, life.fail);

    const header = new Signal<Header | undefined>(undefined);
    life.timer(() => {
      if (!header.peek()) life.fail(new Error("Stream encoders did not start within five seconds"));
    }, ms(5000));
    const active = await life.ready(broadcast.out.active);
    if (!active || life.abort.aborted) return;
    await Promise.all(encoders.map(encoder => life.ready<unknown>(encoder.out.catalog)));
    if (life.abort.aborted) return;

    const subscribe = (track: string) => life.use(active.track(track).subscribe({
      ranges: [{ start: { live: { min: ms(250) } } }],
    }).ordered());
    const catalog = subscribe("catalog.json");
    async function readCatalog() {
      while (!life.abort.aborted) {
        const item = await life.wait(catalog.readFrame());
        if (!item) break;
        header.set({
          version: Number(item.group), audio: !!audio, video: !!video,
          catalog: new Blob([item.payload as Uint8Array<ArrayBuffer>]),
        });
      }
      if (!life.abort.aborted) throw new Error("Stream catalog ended");
    }

    // Each delete runs independently. Stopping skips the delay and drains all writes.
    const deletes = new Set<Promise<void>>();
    async function remove(url: string) {
      await life.wait(sleep(ms(250)));
      try { await graffiti.delete(url, session); }
      catch (error) {
        if (!(error instanceof Error && error.name === "GraffitiErrorNotFound")) throw error;
      }
    }

    async function forward(track: "audio" | "video") {
      const frames = subscribe(track);
      await life.ready(header);
      let lastHeader = -Infinity;
      while (!life.abort.aborted) {
        const frame = await life.wait(frames.readFrame());
        checkTracks();
        if (life.abort.aborted) return;
        if (!frame) throw new Error("Stream capture ended");

        // A join point carries its own catalog. A late viewer can start on
        // either track without a separate announcement or another channel.
        const join = frame.frame === 0 && (track === "video" || performance.now() - lastHeader >= 250);
        if (join) lastHeader = performance.now();
        const moq = {
          format, stream: id, track, group: Number(frame.group), frame: frame.frame,
          timestamp: Math.round(frame.timestamp.asMicros()), payload: new Blob([frame.payload as Uint8Array<ArrayBuffer>]),
          ...(join && { header: header.peek() }),
        };
        const { url } = await graffiti.post({ channels, allowed, value: join ? { ...value, moq } : { moq } }, session);
        const task = remove(url).catch(life.fail).finally(() => deletes.delete(task));
        deletes.add(task);
        if (deletes.size > 1024) throw new Error("Stream cleanup is falling behind");
      }
    }

    const tasks = [readCatalog()];
    if (video) tasks.push(forward("video"));
    if (audio) tasks.push(forward("audio"));
    await Promise.all(tasks.map(task => task.catch(life.fail)));
    await Promise.all(deletes);
  }
}
