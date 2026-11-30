# Graffiti Outbox

Hold object posts in the browser's Cache API before publishing them through another Graffiti implementation. Pending posts and their final URLs survive refreshes.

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
// Reads through the wrapper already see it. Delete before upload to cancel it.
await graffiti.delete(object, session);

const note = await graffiti.post(
  { value: { text: "Keep this" }, channels: ["notes"] },
  session,
);
await graffiti.flush(note.url, session); // Publish now and await confirmation.
```

`gracePeriod` defaults to 1000 milliseconds (one second). `cacheName` defaults to `graffiti-outbox-v1`; give different backends different names, and reuse each name after refresh.

`GraffitiLocal` exposes the same hooks and can replace decentralized storage in this example. Using either implementation without the wrapper keeps its usual storage-confirmed writes.

The two implementation hooks are deliberately outside the global Graffiti API:

- `preparePost(object, session)` returns serializable data with an `object` property containing the final object and URL, without publishing it. Additional fields can hold encoded bytes or other implementation-specific data.
- `postPrepared(prepared, session)` publishes that exact data. Background retries reuse the prepared object and URL; keep the prepared data unchanged between calls. The implementation handles publication errors and cleanup.

Credentials are not cached. After refresh, scheduled uploads resume on the implementation's login events or when a read, write, or flush supplies the session. Background failures retry after five seconds. If an explicit `flush()` fails, it throws the error and discards the pending post. Post the object again to retry. Each wrapper runs at most four background uploads at once. Canceling a waiting post removes its scheduled work too. Explicit flushes do not wait behind unrelated uploads.

While this page has pending object writes, the outbox requests the browser's confirmation dialog before closing, refreshing, or navigating away. The warning is removed when the writes finish or are canceled. Resuming cached posts restores it. Browsers control the wording and may suppress the dialog, especially on mobile or in sandboxed frames; Cache Storage remains the recovery mechanism. Continuous realtime writes can keep the warning active until those writes are canceled or published.

Pending posts appear in `get()` and discovery, filtered by schema and each object's allowed list. A bounded local change log supports continuation cursors; readers that fall behind restart discovery. Published posts and canceled uploads leave the outbox. Media operations pass through unchanged.

Deletion waits for any upload currently in progress. If the post is still pending, it cancels it; otherwise it calls the implementation's `delete()`. Either successful path records a local tombstone, so an optimistic reader sees deletion even if it missed publication. A failed background upload can be canceled without trying to publish it again. Remote deletions are not queued for retry.

If a page closes after publication succeeds but before its cached entry is removed, resuming can publish it again. Decentralized storage can retain duplicate copies in that case.

This browser wrapper requires Cache Storage and Web Locks; storage failures reject the write. The cache is trusted, and credentials are checked by the implementation when publishing. Use the original object URLs; backend-specific aliases are not normalized.
