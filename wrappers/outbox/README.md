# Graffiti Outbox

The Graffiti outbox enables local-first object posts. `post` resolves once the prepared object is saved in
Cache Storage, and publication happens in the background. Pending posts survive page refreshes.

The outbox works over any existing Graffiti implementation that exposes these intermediate post methods:

- `preparePost(partialObject, session)`: Prepares a post for publication without actually publishing it.
- `postPrepared(prepared, session)`: Publishes a prepared post. The prepared data must be unchanged between calls.

These non-API methods are necessary for the outbox to determine an object's final URL before the object is fully published. Both the [decentralized](../../implementations/decentralized) and [local](../../implementations/local) implementations expose these methods.

The outbox has a configurable grace period for posts, defaulting to one second. During this period, `delete` cancels a post locally.
This enables other layers (e.g. the peer-to-peer wrapper) to intercept short-lived posts and avoid the cost of
publishing them to the persistent backend. Deleting an already published object waits for the underlying implementation.

[`flush`ing](https://api.graffiti.garden/classes/Graffiti.html#flush) a post publishes it immediately, bypassing the grace period. Flushing also gives feedback on the success or failure of the operation, which is useful for
critical posts.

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
