import { Origin, Time } from "@moq/net";
import { Effect } from "@moq/signals";
import { Audio, Video, Broadcast, Sync } from "@moq/watch";
import { broadcastName } from "./common.js";
import type { Description } from "./schema.js";

/** Adapt MoQ's public decoders to native tracks, without connecting audio to speakers. */
export function createOutput(origin: Origin.Producer, description: Description) {
  const stream = new MediaStream();
  const resources: { close(): void }[] = [];
  const close = () => {
    while (resources.length) resources.pop()!.close();
    stream.getTracks().forEach(track => track.stop());
  };
  const audioReady = Promise.withResolvers<void>();
  try {
    const broadcast = new Broadcast({ origin, name: broadcastName });
    resources.push(broadcast);
    const sync = new Sync({ delay: Time.Milli(120) });
    resources.push(sync);
    if (description.video) {
      const source = new Video.Source({ broadcast, supported: Video.Decoder.supported });
      resources.push(source);
      const decoder = new Video.Decoder({ source, sync });
      resources.push(decoder);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      // One portable output path; MoQ keeps video presentation in sync with audio.
      const renderer = new Video.Renderer({ decoder, canvas, visible: "always" });
      resources.push(renderer);
      for (const track of canvas.captureStream().getVideoTracks()) stream.addTrack(track);
    }
    if (description.audio) {
      const source = new Audio.Source({ broadcast, supported: Audio.Decoder.supported });
      resources.push(source);
      const decoder = new Audio.Decoder({ source, sync });
      resources.push(decoder);
      const effect = new Effect();
      resources.push(effect);
      effect.run(inner => {
        const node = inner.get(decoder.out.root);
        if (!node) return;
        const destination = (node.context as AudioContext).createMediaStreamDestination();
        node.connect(destination);
        const tracks = destination.stream.getAudioTracks();
        for (const track of tracks) stream.addTrack(track);
        audioReady.resolve();
        inner.cleanup(() => {
          node.disconnect(destination);
          for (const track of tracks) { stream.removeTrack(track); track.stop(); }
        });
      });
    } else audioReady.resolve();
    return { stream, ready: audioReady.promise, close };
  } catch (error) { close(); throw error; }
}
