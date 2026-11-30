# Device demo

This integration demo needs the [outbox wrapper](https://github.com/graffiti-garden/graffiti/pull/128) and [realtime wrapper](https://github.com/graffiti-garden/graffiti/pull/129) PRs in addition to this package. The streaming package itself builds and tests over Local without them. Use the combined checkout until those PRs land; the older experimental realtime package does not provide `GraffitiRealtime`.

From the monorepo root, build the demo dependencies once:

```sh
npm run build --workspace @graffiti-garden/implementation-decentralized
npm run build --workspace @graffiti-garden/wrapper-outbox
npm run build --workspace @graffiti-garden/realtime
npm run build:js:browser --workspace @graffiti-garden/wrapper-vue
npm run demo --workspace @graffiti-garden/streaming
```

Open `http://localhost:52283/`. For another device, expose this server through an HTTPS tunnel; a plain LAN HTTP address cannot request camera/microphone access.

1. Copy the test link to the second device. Sign in to Graffiti on both. They may use the same account or different accounts.
2. Choose camera + microphone or microphone only, then Start sharing. You can share in both directions.
3. Remote streams initially play muted. Use Enable sound to hear them.
4. Try a late join and stop/restart. Use Stop sharing before closing a tab so its objects are removed.
5. Try reloading both pages without clearing site data, then share again. If anything fails, copy Diagnostics (v13) from both devices.

Diagnostics record errors, API and cache-operation timing, pending cache entries,
lock ownership, timer delays, decoded media, publication attempts, and connection
candidate counts. They use the public preparation/publication hooks and browser
APIs instead of reaching into Decentralized's outbox internals. Request arguments,
media payloads, full SDP, and session credentials are not logged. Preview only
skips encoding and publishing.

During a call, pending outbox and live entries should level off instead of growing
with the total frame count; live entries are capped at 1,024 per account. Actual
audio/video persistent-upload counts should stay at zero. After stopping, pending
frame records should drain. Listening still holds a live room, so its small
signaling records can remain until the page leaves.

This demo publishes public MoQ frame objects in a random channel. It wraps Decentralized in Outbox with a 5-second grace period, then Realtime, without TURN. Network pairs that cannot connect directly will not reliably receive the short-lived frames through storage. MoQ's player uses a 120 ms jitter buffer; this is not a measurement of end-to-end network latency. Diagnostics show decoded frames and audio progress. The HTTP server serves the streaming and cursor demos and the built browser packages, including Opus worker/WASM assets.
The cursor demo is at `http://localhost:52283/cursors/`. Copy its room link to
another device, sign in, and move or drag inside the box. Positions should
follow live with each account's username. Close one page: its cursor should
disappear within three seconds. Reload it and move again to check reconnection.
The complete application is [one HTML file under 100 lines](../../../wrappers/realtime/demo/index.html),
using ordinary post/delete calls, Vue discovery with `autopoll`, and
`<graffiti-actor-to-handle>`. Only publishing has a timer; the realtime wrapper
paces continuous discovery. This standalone demo serves the unreleased packages
and Vue locally; a Social.Wiki document gets its imports and routing from the runtime.

See [the performance notebook](../test/performance/NOTES.md) for measured results,
fault-injection runs, and the production audit. Synthetic browser tests do not
replace the physical iPhone check.
