# Graffiti Realtime Wrapper

This library wraps around an existing Graffiti implementation to enable high-bandwidth and realtime data transfer for ephemeral and synchronous interactions like games, collaborative editing, and live media streams.
When requests are made at a high rate, it adaptively opens peer-to-peer connections to share live updates.
With the [decentralized implementation](../../implementations/decentralized/client)’s grace period, deleting a short-lived object before publication starts cancels the write locally.

Under the hood it uses [Trystero](https://trystero.dev/) for WebRTC and signaling, and Graffiti for actor authentication.

Usage looks like this:

```ts
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiRealtime } from "@graffiti-garden/wrapper-realtime";

// Allow one second to cancel short-lived posts before publication.
const storage = new GraffitiDecentralized({ gracePeriod: 1000 });
// Realtime wrapper to share live updates over WebRTC
const graffiti = new GraffitiRealtime(storage);

// Example: send the player's position in a game to other players
let current;
try {
  while (true) {
    const { x, y } = getPlayerPosition();

    const previous = current;

    current = await graffiti.post({
      value: { x, y, time: Date.now() },
      channels: ["game-channel"],
    }, session);

    if (previous) {
      // Deleting the previous position during the grace period
      // cancels the write before it reaches the server.
      await graffiti.delete(previous, session);
    }

    await new Promise(r => setTimeout(r, 50));
  }
} finally {
  if (current) await graffiti.delete(current, session);
}
```

## Adaptive Switching to Peer-to-Peer

A `post`, `delete`, or `discover` opens a peer room if another operation on the same channel is still running or finished within the last second. A one-off or infrequent operation uses the underlying implementation. The wrapper returns to storage-only mode after 5 seconds of inactivity. A deletion keeps a room open only if the wrapper already knows the object's channels.

In realtime mode, a fresh `discover` still queries storage but subsequent `continueDiscover` calls only reach into persistent storage every 20 seconds, even when other peers aren't present. This vastly reduces load on the storage servers during continuous polling.

When discovering across multiple channels, you may see the same `object.url` more than once with different `channels`.

To increase `maxSize`, start a new `discover`. Increasing it when the cursor or any queried channel is already live throws `GraffitiErrorCursorExpired`.

For explicit storage confirmation, such as before sharing a link outside the app, [`flush`](https://api.graffiti.garden/classes/Graffiti.html#flush) the `post` or `delete`. Flushing a post skips its grace period. Deletions have no grace period.

## Server Options

Optionally, you may configure relays and STUN/TURN servers by passing them into the constructor. We use Trystero's defaults.

```ts
const graffiti = new GraffitiRealtime(storage, {
  relayUrls: ["wss://relay.example.com"],
  iceServers: [
    { urls: "stun:stun.example.com:3478" },
    { urls: "turn:turn.example.com:3478", username, credential },
  ],
});
```

## Graffiti Signaling

Signaling currently is done over Nostr relays, which allow anonymous writes, unlike Graffiti. There is an example of using [Graffiti for signaling](examples/graffiti-signaling.ts) that could be used in the future but it is not used now.
