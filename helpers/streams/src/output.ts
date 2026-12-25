import { Origin, Time } from "@moq/net";
import { Effect } from "@moq/signals";
import { Audio, Video, Broadcast, Sync } from "@moq/watch";
import { broadcastName, type Resources } from "./common.js";
import type { Description } from "./schema.js";

/** Adapt MoQ's public decoders to native tracks, without connecting audio to speakers. */
export function createOutput(origin: Origin.Producer, description: Description, resources: Resources) {
  const stream = new MediaStream();
  resources.use({ close: () => stream.getTracks().forEach(track => track.stop()) });
  const broadcast = resources.use(new Broadcast({ origin, name: broadcastName }));
  const sync = resources.use(new Sync({ delay: Time.Milli(120) }));
  if (description.video) {
    const source = resources.use(new Video.Source({ broadcast, supported: Video.Decoder.supported }));
    const decoder = resources.use(new Video.Decoder({ source, sync }));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    // One portable output path; MoQ keeps video presentation in sync with audio.
    resources.use(new Video.Renderer({ decoder, canvas, visible: "always" }));
    for (const track of canvas.captureStream().getVideoTracks()) stream.addTrack(track);
  }
  if (!description.audio) return Promise.resolve(stream);

  const source = resources.use(new Audio.Source({ broadcast, supported: Audio.Decoder.supported }));
  const decoder = resources.use(new Audio.Decoder({ source, sync }));
  const ready = Promise.withResolvers<MediaStream>();
  resources.use(new Effect(inner => {
    const node = inner.get(decoder.out.root);
    if (!node) return;
    const destination = (node.context as AudioContext).createMediaStreamDestination();
    node.connect(destination);
    const tracks = destination.stream.getAudioTracks();
    for (const track of tracks) stream.addTrack(track);
    ready.resolve(stream);
    inner.cleanup(() => {
      node.disconnect(destination);
      for (const track of tracks) { stream.removeTrack(track); track.stop(); }
    });
  }));
  return ready.promise;
}
