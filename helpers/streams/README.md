# Graffiti Streams

Publish a native `MediaStream` and watch live audio and video over the Graffiti object API. [MoQ](https://moq.dev/) handles capture, encoding, decoding and playback timing locally. All media and setup bytes travel through Graffiti.

## Publish

```ts
import { postStream } from "@graffiti-garden/helper-streams";

const input = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
const publication = postStream(graffiti, input, {
  channels: ["my-call"],
  value: { label: "Camera" },
  // allowed: [bob.actor], // Omit for a public stream.
}, session);

publication.done.catch(showError).finally(() => {
  input.getTracks().forEach(track => track.stop());
});

stopButton.onclick = () => publication.stop();
```

`postStream(graffiti, input, object, session)` returns `{ id, done, stop }` immediately. The ID distinguishes publications by the same actor. The helper copies the Graffiti post object and selects the first live track of each kind. Starting without a live track or using the reserved field `value.moq` rejects `done`.

Call `await publication.stop()` to stop sharing, including during setup. Repeated calls wait for the same shutdown. The `done` promise resolves when outstanding posts and deletes finish and rejects on failure.

The application owns the input tracks. Ending either selected track ends the whole publication. Set `track.enabled = false` to mute temporarily. Start another publication to share another source or change the track layout.

## Discover

**The query selects what plays.** Use `for await` to receive a native `MediaStream` for each matching publication. A tombstone tells you when to remove it.

```ts
import { discoverStreams } from "@graffiti-garden/helper-streams";

const schema = {
  properties: { value: {
    properties: { label: { type: "string" } },
    required: ["label"],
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
    video.title = result.object.value.label; // Inferred as a string from the schema.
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

`discoverStreams(graffiti, channels, schema, options?)` returns an async generator. Pass a session or Graffiti read options (`session`, `maxSize`, `refresh`) as the last argument for authenticated reads. Omit it to discover public streams. The default maximum object size is 3 MiB. A smaller limit can admit audio and setup data while dropping every video keyframe. If a received stream plays audio but shows no picture, retry with a larger limit.

- The first `next()` starts discovery. The schema matches the whole Graffiti object at a join point. Each matching publication yields `{ id, object, stream }` once its tracks are ready. Use `id` to identify it. The object's URL is temporary.
- Playback continues between reads. After roughly three seconds without fresh media, discovery stops that stream's tracks and yields `{ id, object, tombstone: true }`. A publication that starts and ends between reads is skipped.
- A failed source yields `{ id, error }`. A recoverable Graffiti error yields `{ origin, error }`. Other streams continue playing. A fatal read error closes all players and rejects the current or next read.
- **Keep the iterator open for as long as you want playback.** A `break`, an exception in the loop or `await discovery.return()` stops every output track belonging to this query, even with a pending `next()`. The loop ends without individual tombstones on shutdown. Use `finally` for remaining UI cleanup. Other queries and publishers continue independently.

For a small call, give everyone the same channel. Filter out your own preview using an instance ID in `value`, as in the [demo](demo/app.js). For a large call, list participants with ordinary Graffiti objects and advertise a separate channel for each publication. Discover just the channels you want. A schema prevents unwanted decoders from starting. An implementation such as Realtime may still deliver other objects on a subscribed channel. Use `allowed` to restrict access.

## Delivery and storage

The helper uses only `post`, `delete`, `discover` and `continueDiscover`. Publishers and viewers must use the same frame format (currently `moq-hang/3`). Each frame is a short-lived object containing a Blob. Video group starts and periodic audio frames carry the MoQ catalog and application metadata so viewers can start on the first matching frame with setup data. MoQ targets a 120 ms playback delay. The helper schedules each deletion independently after about 250 ms and never flushes. Delivery must be fast enough to see the frames before deletion.

With Local, use `new GraffitiLocal({ continueBuffer: 0 })`. For live peer delivery, set an upload grace period on Decentralized before wrapping it in Realtime.

```js
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiRealtime } from "@graffiti-garden/wrapper-realtime";

const storage = new GraffitiDecentralized({ gracePeriod: 1000 });
const graffiti = new GraffitiRealtime(storage);
```

Decentralized defaults to zero delay. A one-second grace period normally allows queued frames to be deleted before upload. Delayed cleanup, unavailable persistent browser storage or an explicit flush can still cause uploads. **Await every publication's `stop()` before signing out** so the session is available to finish deletion.

## Browser support and testing

The package can be imported from ESM or CommonJS in Node. Capture and playback need browser media APIs. Audio currently requires native `AudioEncoder`, `AudioDecoder`, `AudioData`, `EncodedAudioChunk` and Web Audio. Video uses WebCodecs and canvas capture. MoQ selects the codec, so the devices must support compatible formats. Video-only streams work independently of audio support. See [codec compatibility notes](test/performance/COMPATIBILITY.md) before changing the dependency versions or adding fallbacks.

After building the Graffiti API, Local and Decentralized workspaces, run `npm test --workspace @graffiti-garden/helper-streams` and `npm run check --workspace @graffiti-garden/helper-streams`. See the [device demo](demo/README.md) and [performance tests](test/performance/NOTES.md) for end-to-end checks.
