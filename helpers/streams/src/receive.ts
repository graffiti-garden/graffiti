import { timeout } from "@moq/clock";
import { Origin, Time, type Group, type Track } from "@moq/net";
import { Player } from "@moq/watch";
import { lifetimeMs, ms, name, requireAudio, type Lifetime } from "./common.js";
import type { Frame, Header } from "./schema.js";

// Graffiti may reorder, duplicate or skip objects. MoQ needs consecutive
// frames within a group. A new group supersedes any gaps in the old one.
function writer(track: Track.Producer) {
  let group: Group.Producer | undefined;
  let key = -1, next = 0, size = 0;
  const pending = new Map<number, Group.Frame>();

  return (frame: Frame, payload: Uint8Array) => {
    if (frame.group < key) return false;
    if (frame.group > key) {
      group?.finish();
      group = undefined;
      key = frame.group;
      next = size = 0;
      pending.clear();
    }
    if (frame.frame < next || pending.has(frame.frame)) return false;
    size += payload.byteLength;
    if (size > 8 * 1024 * 1024) throw new Error("Too many buffered stream bytes");
    pending.set(frame.frame, { timestamp: Time.Timestamp.fromMicros(frame.timestamp), payload });
    let data = pending.get(next);
    if (!data) return false;
    do {
      // Each audio packet is a complete group. Video can have dependent frames.
      if (frame.track === "audio") track.writeFrame(data);
      else if (group) group.writeFrame(data);
      else group = track.appendGroup(data);
      size -= data.payload.byteLength;
      pending.delete(next++);
      data = pending.get(next);
    } while (data);
    return true;
  };
}

/** Feed an in-memory MoQ player. Only Graffiti connects the two devices. */
export function createPlayer(life: Lifetime, header: Header, ready: (stream: MediaStream) => void) {
  if (!header.video && !header.audio) throw new Error("Empty stream");
  if (header.video && !globalThis.VideoDecoder) throw new Error("Video playback requires WebCodecs");
  if (header.audio) requireAudio();
  const origin = life.use(new Origin.Producer());
  const route = life.use(origin.route(name, { hidden: true }));
  const catalog = life.use(route.broadcast.createTrack("catalog.json", { timescale: Time.Timescale.MILLI })!);
  const open = (track: string) => writer(life.use(route.broadcast.createTrack(track, {
    timescale: Time.Timescale.MICRO, maxAge: ms(lifetimeMs),
  })!));
  const media = { video: header.video && open("video"), audio: header.audio && open("audio") };
  route.announce();

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const player = life.use(new Player({
    origin, name, delay: ms(120), video: { canvas, visible: "always", backend: "2d" }, audio: { volume: 0 },
  }));
  for (const component of [player.broadcast, player.audio, player.video, player.renderer, player.audio.source, player.video.source]) {
    life.watch(component.out.error, life.fail);
  }

  // The application owns playback. Route audio to the returned track only.
  async function output() {
    const [audio] = await Promise.all([
      header.audio && life.ready(player.audio.out.root),
      header.video && life.ready(player.video.source.out.track),
    ]);
    if (life.abort.aborted) return;
    // The application can change membership of the returned MediaStream.
    const tracks: MediaStreamTrack[] = [];
    life.cleanup(() => tracks.forEach(track => track.stop()));
    if (header.video) tracks.push(canvas.captureStream().getVideoTracks()[0]);
    if (audio) {
      const destination = (audio.context as AudioContext).createMediaStreamDestination();
      audio.connect(destination);
      life.cleanup(() => audio.disconnect(destination));
      tracks.push(destination.stream.getAudioTracks()[0]);
    }
    ready(new MediaStream(tracks));
  }
  void timeout(ms(5000), output()).catch(life.fail);

  let version = -1;
  return async (frame: Frame) => {
    const write = media[frame.track];
    if (!write) return false;
    const update = frame.header && frame.header.version > version ? frame.header : undefined;
    // return() can close a group while a Blob is being read.
    const bytes = await life.wait(Promise.all([frame.payload.arrayBuffer(), update?.catalog.arrayBuffer()]));
    if (!bytes || life.abort.aborted) return false;
    if (update && bytes[1]) {
      version = update.version;
      catalog.writeFrame({ timestamp: Time.Timestamp.fromMillis(version), payload: new Uint8Array(bytes[1]) });
    }
    return write(frame, new Uint8Array(bytes[0]));
  };
}
