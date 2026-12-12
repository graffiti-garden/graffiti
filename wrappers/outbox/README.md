# Graffiti Outbox

The Graffiti outbox enables local-first modifications to objects. `post` and `delete` operations resolve immediately
and are published in the background via the outbox. Pending modifications survive page refreshes.

The outbox works over any existing Graffiti implementation that exposes these intermediate post methods:

- `preparePost(partialObject, session)`: Prepares a post for publication without actually publishing it.
- `postPrepared(prepared, session)`: Publishes a prepared post. The prepared data must be unchanged between calls.

These non-API methods are necessary for the outbox to determine an object's final URL before the object is fully published. Both the [decentralized](../../implementations/decentralized) and [local](../../implementations/local) implementations expose these methods.

The outbox also allows for a configurable grace period for posts, which allows users to cancel a post before it is published.
This enables other layers (e.g. the peer-to-peer wrapper) to intercept short-lived posts and avoid the cost of
publishing them to the persistent backend.

[`flush`ing](https://api.graffiti.garden/classes/Graffiti.html#flush) a post or deletion will publish it immediately, bypassing the grace period. Flushing also gives feedback on the success or failure of the operation, which is useful for
critical posts.

Due to potential issues with timers when browser are not in view, the outbox also pauses automatic publication when the window is hidden. This prevents intended cancellations (e.g. in the [Realtime](../realtime) layer) from accidentally being published while the user is away. Returning to the window resumes the remaining delay.

```js
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import { GraffitiOutbox } from "@graffiti-garden/wrapper-outbox";

const storage = new GraffitiDecentralized();
const graffiti = new GraffitiOutbox({
  graffiti: storage,
  gracePeriod: 1000,
  preparePost: storage.preparePost,
  postPrepared: storage.postPrepared,
});

const object = await graffiti.post(
  { value: { x: 1, y: 2 }, channels: ["game"] },
  session,
);
// Fast deletes can cancel a post before it touches the persistent backend
await graffiti.delete(object, session);

const note = await graffiti.post(
  { value: { text: "Keep this" }, channels: ["notes"] },
  session,
);
await graffiti.flush(note.url, session); // Publish now and await confirmation.
```
