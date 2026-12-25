# Streaming performance tests

Two Playwright pages send and receive a generated 640 × 360 video at 15 fps
and continuous audio. The fixture uses a local signaling relay, WebRTC, the
Realtime wrapper and the Decentralized test server. It supplies test identities
and filters media frames from the receiver's storage reads so the media must
cross the peer connection. No public account or physical camera is required.

## Reproduce a reload

From the repository root, install dependencies and build the workspaces once.
Use the Playwright browser installed for the project.

```sh
npm ci
npm run build
PERF_SECONDS=30 PERF_HISTORY=1500 PERF_RELOAD=1 PERF_LABEL=reload \
  npm run test:performance --workspace @graffiti-garden/helper-streams
```

The sender posts and deletes 1,500 objects, completes a call and waits for its
outbox to empty. Both pages reload with their existing data. The second call
measures startup separately from the 30-second steady interval. The fixture
also checks the upload log and outbox after shutdown.

Inspect `/tmp/graffiti-performance-reload.json` for the summary and raw samples.
An error during playback writes a separate file ending in `-failure.json`.
Change `PERF_LABEL` to keep successive runs.

## Interpret the measurements

- `firstVideoMs` starts before publication and ends at the first video decode.
  `catalogWaitMs` measures the interval from the first received media packet
  to that decode. It includes decoder startup.
- Each track reports encoded, posted, received and decoded counts. Counts can
  differ at the window boundaries. Decode lag excludes capture and presentation.
- The audio monitor samples the returned native stream. Check both the fraction
  of silent samples and the longest run. Video presentation alone cannot
  establish audio continuity.
- The demo uses a one-second upload grace period. With orderly shutdown, expect
  peer identity metadata, zero media uploads and an empty outbox.
  This test does not simulate abrupt browser termination.

## Local results

In one Chromium 159 reload run with the settings above, the first video frame
decoded in 354 ms. In the steady 30 seconds, 449 video frames and 1,506 audio
packets decoded. The monitor measured 0.107% silence and a longest gap of
16 ms. Only two peer metadata writes reached storage. The outbox drained.

### Async iteration and playback

A separate comparison alternated the callback build and `discoverStreams()`
with fresh browser contexts for each trial. Both builds used the same MoQ
versions, packet format and timing. The sender drew numbered frames and
played a tone. The receiver sampled the video and audio from the returned
stream. These medians include peer setup with the JavaScript already loaded.
They exclude permission prompts and bundle downloads.

| Chromium measurement | Trials per build | Callback | Async generator |
| --- | ---: | ---: | ---: |
| Publish to first picture | 6 | 423 ms | 421 ms |
| Publish to first sound | 6 | 457 ms | 455 ms |
| Late join to first picture | 12 | 356.2 ms | 362.6 ms |
| Late join to first sound | 12 | 363.9 ms | 374.2 ms |
| First setup packet to live tracks on late join | 12 | 37.0 ms | 37.5 ms |

Late viewers joined 1.35 to 1.8 seconds after publication started. They
can connect at different points in a video group. Timing from the first
matching setup packet separates player startup from the wait for that packet.

In an 18 s playback run per build, the generator consumer paused after
the first result. Both builds displayed all 270 numbered frames. The 95th
percentile from drawing a frame to seeing it was 145 ms in both. The
callback run had no measured audio gaps. The generator run had a single
16 ms gap. The browser tests also check that playback continues between
reads, unseen arrivals expire and `.return()` interrupts a pending read.
Short desktop runs with a Chromium sender and Firefox and WebKit receivers
passed with no measured audio gaps.

### Why repeat setup data?

In the earlier callback comparison, sending setup data only with video
keyframes during an audio/video call saved bandwidth, but the first picture
arrived 115 ms later across three paired trials. The publisher therefore
also sends setup data periodically with audio. Compared with the original
two-step API, median incoming WebRTC data-channel traffic rose from 822 to
857 kb/s in two paired runs, including Graffiti envelopes and deletes.
Posts fell from about 69 to 65 per second. The updated MoQ libraries also
increased the gzip size of the standalone browser bundle from 159 KB to
283 KB. Results vary with the device, content and network.

## Isolate a regression

| Setting | What it changes |
| --- | --- |
| `PERF_BROWSER`, `PERF_RECEIVER_BROWSER` | Choose `chromium`, `firefox` or `webkit`. The receiver defaults to the sender's engine. |
| `PERF_SHARED=1` | Share browser storage between same-engine pages. The default uses separate contexts. |
| `PERF_FRESH_PAGES=1` | Seed history in a separate page, then close it before setup. |
| `PERF_WARM_READER=1` | Run a receiver storage read before the call. |
| `PERF_NETWORK_MS` | Delay test server requests by this many milliseconds. Peer traffic follows the local network path. |
| `PERF_STORAGE_DETAILS=1` | Record individual cache operations. |
| `PERF_FAKE_CAMERA=1` | Use the browser's simulated camera in Chromium or Firefox. |

The standalone scripts in this directory isolate browser storage behavior.
`cache-lifecycle.mjs` compares temporary and persistent WebKit contexts,
`cache-reload.mjs` checks reused keys across reloads, and `cache-scale.mjs`
measures lookup and enumeration costs as history grows. Run them with Node.
For camera, screen sharing and sign-out checks, see the [device demo](../../demo/README.md).
