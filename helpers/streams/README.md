# Graffiti Streams

Live audio/video through the Graffiti object API. [MoQ](https://moq.dev/) handles capture, codecs and synchronization. Applications receive ordinary `MediaStream`s for playback, recording or Web Audio.

## Publish

`postStream()` returns immediately. You can stop sharing while the encoders are still starting. If the encoders fail to produce a catalog within five seconds, `done` rejects.

```ts
import { postStream } from "@graffiti-garden/helper-streams";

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

Discovery reports a source as soon as its first announcement matches the schema. The schema filters the whole Graffiti object and infers the type of its metadata. Each call to `receive()` immediately gives you a receiver. Await `receiver.stream` for the native media tracks.

```ts
import { discoverStreams, type ReceivedStream } from "@graffiti-garden/helper-streams";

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
| `postStream(graffiti, input, { channels, value, allowed? }, session)` | Accepts a Graffiti post object and immediately returns `{ id, done, stop }`. Setup and publishing errors reject `done`. Uses the first live track of each kind. If none are live, `done` rejects. The application owns the input tracks. |
| `discoverStreams(graffiti, channels, schema, options?)` | Yields live sources, tombstones and `{ error, origin }` results. Pass Graffiti read options (`session`, `refresh`, `maxSize`), a session directly, or omit the argument for public streams. Receivers use the same options. The default `maxSize` is 3 MiB per object. A smaller limit can exclude video frames. |
| Live source | `{ id, object, receive }`. `object` is the first matching announcement. The opaque `id` stays stable across renewals and distinguishes multiple streams from one actor. Each announcement has its own object URL. |
| `source.receive()` | Returns `{ stream, done, stop }` immediately. The `stream` promise resolves to a native `MediaStream` once its tracks are ready. The application controls playback. |
| Tombstone | `{ id, object, tombstone: true }`. The source has stopped announcing. Ordinary announcement deletion and renewal do not produce application events. |
| `discovery.return()` | Stops discovery even while waiting for the next result. Breaking out of the loop also closes discovery. Existing receivers keep running. |
| `stop()` / `done` | Each publisher and receiver has its own lifetime. `stop()` waits for cleanup. `done` resolves after stopping or source expiry and rejects on failure. |

If you stop a receiver before its tracks are ready, the pending `stream` promise rejects with `AbortError` and `done` resolves normally. A setup failure rejects both promises. Once the stream is ready, later failures reject only `done`.

## Stream lifetime and delivery

Ending any selected track ends the whole publication. For example, `videoTrack.stop()` stops transmission of both video and audio. The microphone can still be live in your local `MediaStream`. Set `videoTrack.enabled = false` to turn off video temporarily and keep sharing audio. The application owns the input tracks and should release them when finished. To change the set of tracks, start a new publication.

Application metadata is copied into every announcement. `value.liveStream` is reserved for the wire protocol. Each announcement includes the codec catalog so a viewer can start playback without waiting for the next one. A saved announcement can briefly show a participant who has already left. Discovery keeps processing renewals while the loop body runs. Close the iterator with `return()` when you finish consuming it manually.

The first announcement expires after 1.5 seconds without a renewal. Each newer announcement resets the timeout to three seconds. Discovery and each receiver measure elapsed time locally, so the sender and viewer can have different wall clocks. After expiry the receiver stops and discovery reports a tombstone. Discovery remembers the last 1,024 expired IDs so a cursor restart can skip old announcements. A newer announcement revives the same ID immediately.

Announcements repeat every 500 ms. Frames and announcements are deleted after roughly 250 ms. Each deletion runs independently so a slow request does not hold up later cleanup. Nothing is explicitly flushed. `stop()` waits for in-flight posts and deletes. If a pending write fails during shutdown, both `stop()` and `done` reject. Publication fails if cleanup falls behind by 1,024 objects.

**Delivery must be fast enough to see objects before deletion.** The helper uses only `post`, `delete`, `discover` and `continueDiscover`. With Local, use `new GraffitiLocal({ continueBuffer: 0 })`. The default one-second pause between reads can miss entire streams.

For live peer delivery, set a grace period on the Decentralized client before wrapping it in Realtime.

```js
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiRealtime } from "@graffiti-garden/wrapper-realtime";

const storage = new GraffitiDecentralized({ gracePeriod: 1000 });
const graffiti = new GraffitiRealtime(storage);
```

**The Decentralized client defaults to zero delay.** With persistent browser storage available, the one-second grace period above gives the helper time to delete queued objects before upload. Storage restrictions, delayed cleanup or an explicit `flush()` can still cause uploads. Expiry controls playback and discovery only. Each Graffiti implementation determines what gets stored.

**Await `publication.stop()` for every publication before signing out.** Deleting queued frames needs a valid session. If the session ends first, pending writes can upload on the next login.

Payloads are `Blob`s in Graffiti objects, with no base64 or separate media fetch. Playback uses a 120 ms jitter buffer, H.264 video capped at 600 kbps and 32 kbps Opus audio in 20 ms frames. The encoder targets a keyframe every half second. When a live canvas or screen stops changing, the publisher refreshes the last image so late viewers can see it. Playback uses canvas capture for native video output and a Web Audio destination for audio. There is no adaptive bitrate or archive.

Both ESM and CommonJS entry points can be imported in Node. Capture and playback require a browser with H.264 WebCodecs and AudioWorklet support. The Opus polyfill covers browsers without native audio WebCodecs. Keep the browser bundle's adjacent `.mjs` worker and `.wasm` assets when hosting or rebundling. Cross-origin hosting must allow CORS. Cross-origin isolation is optional. Some MoQ codec errors are currently reported through the browser console.

After building the API, Local and Decentralized workspaces, run `npm test --workspace @graffiti-garden/helper-streams` for the entry point and Chromium tests. See [the device demo](demo/README.md) and [the performance notebook](test/performance/NOTES.md) for integration testing.
