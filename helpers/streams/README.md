# Graffiti Streams

Publish live audio and video over the Graffiti API.
[MoQ](https://moq.dev/) encodes and decodes the tracks in a [`MediaStream`](https://developer.mozilla.org/en-US/docs/Web/API/MediaStream). Graffiti carries each frame as a short-lived object.

## Publish Streams

```ts
import { postStream } from "@graffiti-garden/helper-streams";

const input = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
const publication = postStream(graffiti, input, {
  channels: ["my-call"],
  // value: { label: "Camera" }, // Optional stream metadata.
  // allowed: [bob.actor], // Omit for a public stream.
}, session);

publication.done.catch(showError).finally(() => {
  input.getTracks().forEach(track => track.stop());
});

stopButton.onclick = () => publication.stop();
```

`postStream(graffiti, input, object, session)` returns `{ id, done, stop }` immediately. The ID distinguishes publications by the same actor. Omit `value` if you have no metadata to share. The helper reserves `value.moq` for stream data.

## Discover Streams

Discovery yields a native `MediaStream` for each matching publication.

```ts
import { discoverStreams } from "@graffiti-garden/helper-streams";

const schema = {
  properties: { value: {
    properties: { label: { type: "string" } },
  } },
} as const;

const discovery = discoverStreams(graffiti, ["my-call"], schema);
stopWatchingButton.onclick = () => discovery.return();

const videos = new Map<string, HTMLVideoElement>();
try {
  for await (const result of discovery) {
    if (result.error) {
      showError(result.error);
      continue;
    }
    if (result.tombstone) {
      videos.get(result.id)?.remove();
      videos.delete(result.id);
      continue;
    }

    const video = document.createElement("video");
    video.title = result.object.value.label ?? "Live stream";
    video.autoplay = video.controls = video.playsInline = true;
    video.muted = true; // Let the viewer enable sound with the controls.
    video.srcObject = result.stream;
    videos.set(result.id, video);
    document.body.append(video);
  }
} catch (error) {
  showError(error);
} finally {
  for (const video of videos.values()) video.remove();
}
```

`discoverStreams(graffiti, channels, schema, options?)` returns an async generator, much like `graffiti.discover`. **Keep the iterator open for as long as you want playback.** A `break`, an exception in the loop or `await discovery.return()` stops every output track belonging to this query, even with a pending `next()`.

`discoverStreams` starts playback for every match. For large calls, use ordinary Graffiti objects to list participants and advertise a separate channel for each stream. Discover only the channels you want to play.

## Delivery and storage

For live peer delivery, set an upload grace period on Decentralized before wrapping it in Realtime. The helper schedules each frame for deletion after about 250 ms. A one-second grace period usually lets the deletion cancel the upload. Delayed cleanup, abrupt exits or an explicit flush can still cause uploads.

```js
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiRealtime } from "@graffiti-garden/wrapper-realtime";

const storage = new GraffitiDecentralized({ gracePeriod: 1000 });
const graffiti = new GraffitiRealtime(storage);
```

**Await every publication's `stop()` before signing out** so the session is available to finish deletion.

## Browser support and testing

Capture and playback need browser media APIs. Audio currently requires native `AudioEncoder`, `AudioDecoder`, `AudioData`, `EncodedAudioChunk` and Web Audio. Video uses WebCodecs and canvas capture. MoQ selects the codec, so the devices must support compatible formats. Video-only streams work independently of audio support. See [codec compatibility notes](test/performance/COMPATIBILITY.md) before changing the dependency versions or adding fallbacks.

After building the Graffiti API, Local and Decentralized workspaces, run `npm test --workspace @graffiti-garden/helper-streams` and `npm run check --workspace @graffiti-garden/helper-streams`. See the [device demo](demo/README.md) and [performance tests](test/performance/NOTES.md) for end-to-end checks.
