# Graffiti Realtime Wrapper

Use the Graffiti API for live objects, backed by another Graffiti implementation. Trystero handles the WebRTC connections; Graffiti handles signaling and actor identity.

```ts
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiOutbox } from "@graffiti-garden/wrapper-outbox";
import { GraffitiRealtime } from "@graffiti-garden/realtime";

const storage = new GraffitiDecentralized();
const outbox = new GraffitiOutbox({
  graffiti: storage,
  preparePost: storage.preparePost,
  postPrepared: storage.postPrepared,
});
const graffiti = new GraffitiRealtime(outbox);

// Each iteration of a game's update loop:
const next = await graffiti.post(
  { value: { x, y }, channels: ["game-channel"] },
  session,
);
if (previousUrl) await graffiti.delete(previousUrl, session);
previousUrl = next.url;

// When the host no longer needs live connections:
await graffiti.close();
```

Readers use `discover` and `continueDiscover` with their usual schemas. Repeated activity within one second opens a peer room; a one-off or infrequent read uses storage. Repeated continuation receives live updates while storage queries are in flight. Empty live polls are paced inside the wrapper, so callers can immediately continue, including Vue's `autopoll`.

The [cursor demo](demo/index.html) uses Vue's `<graffiti-discover autopoll>` and `<graffiti-actor-to-handle>` for live positions and usernames. It has no manual discovery loop or peer cache. Run it with the [shared demo server](../../extras/streaming/demo/README.md) from the separate streaming PR. That device demo also uses the outbox wrapper PR; neither is required to build or test this wrapper over Local.

Live cursors expire after five seconds, or sooner if their reader falls behind the 1,024-entry live window. Catch `GraffitiErrorCursorExpired` and restart discovery. Infrequent storage-only reads keep the underlying implementation's cursor lifetime and caches.

For explicit storage confirmation, such as before sharing a link outside the app:

```ts
const note = await graffiti.post({ value: { text: "Hello" }, channels: ["notes"] }, session);
await graffiti.flush(note.url, session);
```

| Operation | Behavior |
| --- | --- |
| `post` / `delete` | Accept through the underlying implementation, then send permitted views to connected peers. |
| `get` | Use already discovered live objects or the underlying implementation. Explicit refresh checks the underlying implementation. |
| `discover` / `continueDiscover` | Combine live objects, deletions, and storage results. |
| `postMedia` / `getMedia` / `deleteMedia` | Delegate unchanged to the underlying implementation. |
| `flush(url, session)` | Synchronize the pending write at an object URL with storage. |
| `close()` | Close this instance's peer connections and signaling. Accepted writes remain with the underlying implementation. |

The optional [outbox wrapper](../outbox/) saves pending posts in Cache Storage for one second by default. Deleting a pending post cancels publication; longer-lived objects reach storage normally. Realtime needs only the ordinary Graffiti API and owns no upload queue. Without Outbox, writes retain the underlying implementation's confirmation behavior. Media operations are unchanged in either case.

This first version uses one direct room per active channel and account. Idle rooms close after five seconds. Recent live changes expire after five seconds and are capped at 1,024 entries per account. A slow peer gets at most one send in flight; old live updates are not queued behind it. Storage remains responsible for durable history. Live delivery requires a logged-in session and WebRTC; anonymous reads still use storage. TURN and connection pooling across channels are future work. [Streaming](../../extras/streaming/) provides MoQ audio/video helpers over ordinary Graffiti objects. Direct peer content is trusted as that authenticated actor's view; content-address verification remains with the persistent implementation.

For tests, use `new GraffitiRealtime(new GraffitiLocal())`.
