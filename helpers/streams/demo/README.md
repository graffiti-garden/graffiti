# Device demo

From the monorepo root, install the dependencies once and build the workspaces the demo uses.

```sh
npm ci
npm run build -w api -w wrappers/runtime-types -w implementations/utils/modal -w implementations/decentralized/client -w wrappers/realtime
npm run demo --workspace @graffiti-garden/helper-streams
```

Open `http://localhost:52283/` and copy its test link into another browser. A phone needs an HTTPS address. Plain LAN HTTP cannot request camera/microphone access.

1. Sign in on the sending page. Leave the viewer signed out to test public discovery.
2. Choose Camera + microphone, give it a label and click **Add stream**. Use the remote video's controls or **Enable sound** to listen. Use headphones when testing nearby devices.
3. Add a second stream from the same account, with a different label. Each should have its own remote tile.
4. Open another viewer after sharing has already started. It should receive the ongoing stream.
5. Stop one publication. Its remote tile should disappear within roughly three seconds while the other continues.
6. Click **Stop watching** on the viewer. Its remote tiles should disappear while the sender keeps sharing. Click **Watch streams** to find the remaining stream again. Try stopping while a stream is starting and while the room is empty.
7. Sign out while sharing. The demo waits for cleanup before signing out. Sign back in and check that the pending count and media upload attempts remain at zero.
8. Refresh the viewer without clearing site data, then try sharing in both directions. If anything fails, copy **Diagnostics (v19)** from both pages.

The demo uses one `discoverStreams()` loop to play public streams. Its schema excludes publications from this tab before decoding. The loop attaches a native `MediaStream` on arrival and removes its tile on a tombstone. **Stop watching** calls `discovery.return()`, which ends every remote track even when the room is quiet. The loop's `finally` block removes any remaining tiles. Local publications keep running until you click **Stop sharing**, sign out or end a selected input track.

The demo wraps `new GraffitiDecentralized({ gracePeriod: 1000 })` in `GraffitiRealtime`. Decentralized defaults to zero delay. A viewer can start on the first matching frame with setup data. Tiles expire after about three seconds without fresh media. No TURN service is configured, so some network pairs cannot connect directly.

Diagnostics count frames, pending deletions, longest object lifetime, the browser’s video frame count when available, connection states and attempted storage bucket uploads. The demo instruments the Decentralized client's bucket for this count. **Audio and video storage attempts should stay at zero.** Small peer identity proofs are counted separately as “other.” Pending deletions should stay bounded and drain after stopping. No media payloads, credentials or SDP are logged.

The server also serves the existing realtime cursor demo at `/cursors/`. Build `@graffiti-garden/wrapper-vue` first to use it. The browser packages are served locally.
