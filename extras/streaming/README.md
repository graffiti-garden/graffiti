# Graffiti Streaming

Live audio/video through the Graffiti object API. [MoQ](https://moq.dev/) handles capture, codecs and synchronization. Applications receive ordinary `MediaStream`s for playback, recording or Web Audio.

## Publish

`postStream()` returns immediately. You can stop sharing while the encoders are still starting.

```ts
import { postStream } from "@graffiti-garden/streaming";

const input = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
const publication = postStream(
  graffiti,
  input,
  { channels: ["my-call"], value: { label: "Camera" } },
  session,
);
// Release the camera and microphone even if setup fails.
publication.done.catch(showError).finally(() => {
  input.getTracks().forEach(track => track.stop());
});

stopButton.onclick = () => publication.stop();
```

## Discover and receive

Discovery runs continuously. The schema filters the whole Graffiti object and infers the type of its metadata. Each call to `receive()` immediately gives you a receiver. Await `receiver.stream` for the native media tracks.

```ts
import { discoverStreams, type ReceivedStream } from "@graffiti-garden/streaming";

const schema = {
  properties: { value: {
    properties: { label: { type: "string" } },
    required: ["label"],
  } },
} as const;
const discovery = discoverStreams(graffiti, ["my-call"], schema);
stopDiscoveryButton.onclick = () => discovery.return();

for await (const result of discovery) {
  if (result.error) { showError(result.error); continue; }
  if (result.tombstone) { removeParticipant(result.id); continue; }

  const { video, stopButton } = addParticipant(result.id, result.object.actor, result.object.value.label);
  const receiver = result.receive();
  stopButton.onclick = () => receiver.stop();
  void play(video, receiver); // Keep discovering while this receiver starts.
}

async function play(video: HTMLVideoElement, receiver: ReceivedStream) {
  try {
    video.autoplay = true;
    video.controls = true;
    video.playsInline = true;
    video.muted = true; // Let the viewer enable sound using native controls.
    video.srcObject = await receiver.stream;
    await receiver.done;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "AbortError")) showError(error);
  } finally {
    video.srcObject = null;
  }
}
```

## API

| API | Behavior |
| --- | --- |
| `postStream(graffiti, input, { channels, value, allowed? }, session)` | Accepts a Graffiti post object and immediately returns `{ id, done, stop }`. Setup and publishing errors reject `done`. Uses the first audio track and first video track, whichever are present. The application owns the input tracks. |
| `discoverStreams(graffiti, channels, schema, options?)` | Yields live sources, tombstones and `{ error, origin }` results. Pass the usual Graffiti read options (`session`, `refresh`, `maxSize`), a session directly, or omit the argument for public streams. |
| Live source | `{ id, object, receive }`. `object` is the first matching announcement. The opaque `id` stays stable across renewals and distinguishes multiple streams from one actor. Each announcement has its own object URL. |
| `source.receive()` | Returns `{ stream, done, stop }` immediately. The `stream` promise resolves to a native `MediaStream` once its tracks are ready. The application controls playback. |
| Tombstone | `{ id, object, tombstone: true }`. The source has stopped announcing. Ordinary announcement deletion and renewal do not produce application events. |
| `discovery.return()` | Stops discovery even while waiting for the next result. Breaking out of the loop also closes discovery. Existing receivers keep running. |
| `stop()` / `done` | Each publisher and receiver has its own lifetime. `stop()` waits for cleanup. `done` resolves after stopping or source expiry and rejects on failure. |

If you stop a receiver before its tracks are ready, the pending `stream` promise rejects with `AbortError` and `done` resolves normally. A setup failure rejects both promises. Once the stream is ready, later failures reject only `done`.

## Stream lifetime and delivery

Application metadata is copied into every announcement. `value.liveStream` is reserved for the wire protocol. Receivers automatically stop after three seconds without a fresh announcement. This also removes abandoned sources after a lost connection or closed tab. A source that returns after expiry can be discovered again under the same ID.

Frames and announcements are deleted after roughly 250 ms. Each deletion runs independently so a slow request does not hold up later cleanup. Announcements repeat every 500 ms and carry the latest codec catalog, so late viewers need no persistent announcement. Nothing is explicitly flushed. `stop()` waits for in-flight posts and deletes. Publication fails if cleanup falls behind by 1,024 objects.

For live peer delivery, compose the wrappers once:

```js
const storage = new GraffitiDecentralized();
const outbox = new GraffitiOutbox({
  graffiti: storage,
  preparePost: storage.preparePost,
  postPrepared: storage.postPrepared,
});
const graffiti = new GraffitiRealtime(outbox);
```

The default one-second outbox grace allows these short-lived objects to be deleted before upload. Streaming uses only the normal Graffiti API; with Local or another storage implementation, posts and deletes follow that implementation's behavior. The tests exercise both Local and the outbox. Stream expiry is a receiver rule, not a server-side deletion policy.

Payloads are `Blob`s in Graffiti objects, with no base64 or separate media fetch. Playback uses a 120 ms jitter buffer, H.264 video capped at 600 kbps and 32 kbps Opus audio in 20 ms frames. Video keyframes arrive every half second. This version uses canvas capture for native video output and a Web Audio destination for audio; it has no adaptive bitrate or archive.

Requires browser H.264 WebCodecs and AudioWorklet support. The Opus polyfill covers browsers without native audio WebCodecs. Keep the browser bundle's adjacent `.mjs` worker and `.wasm` assets when hosting or rebundling. Cross-origin hosting must allow CORS. Cross-origin isolation is optional. Some MoQ codec errors are currently reported through the browser console.

Run `npm test --workspace @graffiti-garden/streaming` for browser tests over Local. See [the device demo](demo/README.md) and [the performance notebook](test/performance/NOTES.md) for integration testing.
