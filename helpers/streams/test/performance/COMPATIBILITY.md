# Codec compatibility notes for reviewers

The helper pins `@moq/publish`, `@moq/watch`, `@moq/clock` and `@moq/signals`
to 0.22.1 and `@moq/net` to 0.22.3. MoQ handles codec choice, encoding,
decoding, clock alignment, playback scheduling and refreshing still images.
The helper passes the catalog and encoded payloads through Graffiti unchanged.
The format in `value.moq` is now `moq-hang/3`. Upgrade both ends together.

Older versions of this PR overrode browser globals, loaded a codec worker,
converted polyfill timestamps and generated extra frames for still screens.
Please reproduce any regressions in MoQ alone before reintroducing those
workarounds. Graffiti owns audience and author checks, delivery, reordering,
expiration and stopping the session.

## Why check all four native audio APIs?

[The audio check](../../src/common.ts) requires native `AudioEncoder`,
`AudioDecoder`, `AudioData` and `EncodedAudioChunk` on both ends. Even
the publisher uses a decoder to measure audio delay. The check deliberately
excludes some combinations that might work. Video-only calls skip it.

With a mix of native and fallback audio APIs, a broadcast can appear live
without producing sound. We reproduced this outside Graffiti in Chromium
with the versions above. Neither the sampled encoder and broadcast errors
nor the player audio and audio source errors indicated failure.

| Globals hidden before import | Encoded frames in 3.5 s | Output node with nonzero samples |
| --- | ---: | --- |
| None | 177 | Yes |
| Only `AudioDecoder` | 0 | No |
| All four audio APIs | 177 | Yes |

In the middle case Chromium logged `Decoder closed`. Both ends ran in one
page, so this does not isolate a single component. The last case used
separately served fallback assets. The helper does not ship them.

## Repeat the control when upgrading MoQ

1. Use a fresh page per case. Hide the indicated globals before importing
   MoQ. Serve the fallback assets locally and configure `Publish.assets()`
   and `Watch.assets()` for that directory.
2. Feed an oscillator through `createMediaStreamDestination()` into mono
   capture. Give a `Publish.Broadcast` with `onDemand: "off"` and a
   `Watch.Player` the same in-memory `Origin.Producer` and path. Add a
   `Publish.Audio.Encoder`.
3. Sample the encoder and player signals for 3.5 seconds. Connect an analyser
   to `player.audio.out.root` when it appears. Check for nonzero samples.
4. Before relaxing the check, test partial support on each end separately.
   Verify audible output, synchronized video, late joins to a still screen
   and explicit failures for unsupported configurations.

The [performance fixture](NOTES.md) measures capture, delivery and playback
separately. For example, in one Firefox canvas run the encoder produced 150
frames from 242 draws. All 150 reached the decoder. A real camera, a screen
and a phone can behave differently.
