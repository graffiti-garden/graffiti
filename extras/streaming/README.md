# Graffiti Streaming

Live audio/video through the Graffiti object API. [MoQ](https://moq.dev/) handles capture, codecs and synchronization. Applications receive ordinary `MediaStream`s, suitable for playback, recording or Web Audio.

```ts
import { postStream } from "@graffiti-garden/streaming";

const input = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
const publication = await postStream(
  graffiti,
  input,
  { channels: ["my-call"], value: { label: "Camera" } },
  session,
);
publication.done.catch(showError);

// Later, stop sharing and release the camera/microphone.
await publication.stop();
input.getTracks().forEach(track => track.stop());
```

On another device, discover streams continuously. The schema filters the whole object and infers the application metadata's type:

```ts
import { discoverStreams } from "@graffiti-garden/streaming";

const schema = {
  properties: { value: {
    properties: { label: { type: "string" } },
    required: ["label"],
  } },
} as const;
const watching = new AbortController();
leaveButton.onclick = () => watching.abort();
for await (const result of discoverStreams(graffiti, ["my-call"], schema, { signal: watching.signal })) {
  if (result.error) { showError(result.error); continue; }
  if (result.tombstone) { removeParticipant(result.id); continue; }

  // Each result is a separate stream, including several streams from one actor.
  const video = addParticipant(result.id, result.object.actor, result.object.value.label);
  const received = await result.receive({ signal: watching.signal });
  video.srcObject = received.stream;
  video.controls = true;
  video.playsInline = true;
  video.muted = true; // Let the viewer enable sound using native controls.
  await video.play();
  received.done.catch(showError);
  // To stop receiving early: await received.stop().
}
```

| API | Behavior |
| --- | --- |
| `postStream(graffiti, input, { channels, value, allowed?, signal? }, session)` | Starts encoding and returns `{ id, done, stop }`. Uses the first audio track and first video track, whichever are present. The application owns the input tracks. |
| `discoverStreams(graffiti, channels, schema, options?)` | Continuously yields live sources, tombstones and `{ error, origin }` results. The schema filters whole Graffiti objects, including `actor` and application `value` fields. Options accept the usual Graffiti read options plus `signal`. Public discovery needs no session. |
| Live source | `{ id, object, receive }`. `object` is the first matching announcement; `id` stays stable across renewals and includes the actor. Treat `id` as opaque: it is not an object URL. |
| `source.receive({ signal? }?)` | Returns `{ stream, done, stop }` after native tracks are set up. Media may still be arriving. Playback controls belong to the application. |
| Tombstone | `{ id, object, tombstone: true }`. The source has stopped announcing. Ordinary announcement deletion and renewal do not produce application events. |
| `done` / `stop()` | `done` resolves after stop or source expiry, and rejects on failure. `stop()` awaits cleanup. Stopping a receiver does not stop the publisher, discovery or other receivers. Breaking discovery does not stop existing receivers. |

Application metadata is copied into every announcement. `value.liveStream` is reserved for the wire protocol. Receivers automatically stop after three seconds without a fresh announcement. This also removes abandoned sources after a lost connection or closed tab. A source that returns after expiry can be discovered again under the same ID.

Frames and announcements are deleted after roughly 250 ms. Each deletion runs independently so a slow request does not hold up later cleanup. Announcements repeat every 500 ms and carry the latest codec catalog, so late viewers need no persistent announcement. Nothing is explicitly flushed. `stop()` waits for in-flight posts and deletes; publication fails if cleanup falls behind by 1,024 objects.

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
