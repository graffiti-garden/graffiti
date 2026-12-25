# Device demo

From the monorepo root:

```sh
npm run build --workspace @graffiti-garden/implementation-decentralized
npm run build --workspace @graffiti-garden/wrapper-realtime
npm run demo --workspace @graffiti-garden/helper-streams
```

Open `http://localhost:52283/` and copy its test link into another browser. A phone needs an HTTPS address; plain LAN HTTP cannot request camera/microphone access.

1. Sign in on the sending page. Leave the viewer signed out to test public discovery.
2. Choose Camera + microphone, give it a label and click **Add stream**. Use the remote video's controls or **Enable sound** to listen. Use headphones when testing nearby devices.
3. Add a second stream from the same account, with a different label. Each should have its own remote tile.
4. Open another viewer after sharing has already started. It should receive the ongoing stream.
5. Stop one publication. Its remote tile should disappear within roughly three seconds while the other continues.
6. Click **Stop watching** on the viewer. Its remote tiles should disappear while the sender keeps sharing. Click **Watch streams** to find the remaining stream again. Try stopping while a tile is still connecting and while the room is empty.
7. Sign out while sharing. The demo waits for cleanup before signing out. Sign back in and check that the pending count and media upload attempts remain at zero.
8. Refresh the viewer without clearing site data, then try sharing in both directions. If anything fails, copy **Diagnostics (v17)** from both pages.

The demo stores the handle returned by `source.receive()` before awaiting `receiver.stream` for native `<video>` playback. **Stop watching** calls `discovery.return()` and stops each local receiver separately. Local publications keep running until you click **Stop sharing**, sign out or end a selected input track.

The demo wraps `new GraffitiDecentralized({ gracePeriod: 1000 })` in `GraffitiRealtime`. The default delay is zero. A viewer starts connecting on the first announcement. A tile with no renewal expires after about 1.5 seconds. After a renewal, the timeout is three seconds. No TURN service is configured, so some network pairs cannot connect directly.

Diagnostics count frames, pending deletions, longest object lifetime, native presented frames, connection states and attempted storage bucket uploads. The demo instruments the Decentralized client’s bucket for this count. **Audio, video and announcement storage attempts should stay at zero.** Small peer identity proofs are counted separately as “other.” Pending deletions should stay bounded and drain after stopping. No media payloads, credentials or SDP are logged.

The server also serves the existing realtime cursor demo at `/cursors/`; build `@graffiti-garden/wrapper-vue` first to use it. The browser packages and adjacent Opus worker/WASM assets are served locally.
