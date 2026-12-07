# Graffiti Realtime Wrapper

This library wraps around an existing Graffiti implementation to enable high-bandwidth and realtime data transfer for ephemeral and synchronous interactions like games, collaborative editing, and live media streams.
When requests are made at a high rate, it adaptively opens peer-to-peer connections to share live updates.
In conjunction with the [outbox wrapper](../outbox), short-lived objects deleted before publication never reach the underlying implementation, saving signifigant server resources.

Under the hood it uses [Trystero](https://trystero.dev/) for WebRTC and signaling, and Graffiti for actor authentication.

Usage looks like this:

```ts
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiOutbox } from "@graffiti-garden/wrapper-outbox";
import { GraffitiRealtime } from "@graffiti-garden/wrapper-realtime";

// Underlying persistent Graffiti implementation
const storage = new GraffitiDecentralized();
// Outbox wrapper to delay publication and allow cancellation 
const outbox = new GraffitiOutbox({
  graffiti: storage,
  preparePost: storage.preparePost,
  postPrepared: storage.postPrepared,
});
// Realtime wrapper to share live updates over WebRTC
const graffiti = new GraffitiRealtime(outbox);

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
      // Delete the previous position
      // If it happens fast enough, it will
      // never reach the underlying implementation
      // and will only be shared with peers.
      await graffiti.delete(previous, session);
    }

    await new Promise(r => setTimeout(r, 50));
  }
} finally {
  if (current) await graffiti.delete(current, session);
}
```

## Adaptive Switching to Peer-to-Peer

Repeating an operation on a channel, whether it is repeated `post`, `delete`, or `discover`, within one second of its previous completion opens a peer room. Overlapping operations also count. A one-off or infrequent operation uses the underlying implementation. After 5 seconds of inactivity, the wrapper closes the room and returns to storage-only mode.

In realtime mode, a fresh `discover` still queries storage but subsequent `continueDiscover` calls only reach into persistent storage every 20 seconds, even when other peers aren't present. This vastly reduces load on the storage servers during continuous polling.

For explicit storage confirmation, such as before sharing a link outside the app, [`flush`](https://api.graffiti.garden/classes/Graffiti.html#flush) the `post` or `delete` to bypass the outbox's grace period.

## Server Options

Optionally, you may configure relays and STUN/TURN servers by passing them into the constructor. We use Trystero's defaults.

```ts
const graffiti = new GraffitiRealtime(outbox, {
  relayUrls: ["wss://relay.example.com"],
  iceServers: [
    { urls: "stun:stun.example.com:3478" },
    { urls: "turn:turn.example.com:3478", username, credential },
  ],
});
```

## Graffiti Signaling

Signaling currently is done over Nostr relays, which allow anonymous writes, unlike Graffiti. There is an example of using [Graffiti for signaling](examples/graffiti-signaling.ts) that could be used in the future but it is not used now.
