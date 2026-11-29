# Proposal: replay cache before network finishes, retaining errors

Deferred for separate review. No new Graffiti API option.

Start the normal discovery refresh and immediately yield already verified cached
objects. Merge fresh results and confirmed tombstones into the same stream.
Retain yielded network/object errors and thrown schema/cursor errors. Apps can
show cached data alongside an error, or discard results on error; the API supplies
neither per-object freshness nor a separate cache-complete signal.

## Constraints

- Replay only verified originals for the current reader. Reapply schema, channels,
  masking, record kind, and known deletions. Raw inbox messages are not verified data.
- Preserve page checkpoints, pending object retries, deduplication, and protection
  against late reads reviving a deleted key.
- Handle refresh rejections immediately. Cancel prefetch and flush delivered pins
  when the consumer closes.
- A cache phase must yield without filling the current 128-message verification
  queue; otherwise a small cached result set can still wait for the next network page.

## Tradeoffs

Cached objects may briefly appear before a deletion is confirmed. Network failure
or index expiry never proves deletion. Private results must stay reader-scoped.
Offline failure is not necessarily immediate, and `navigator.onLine` does not
prove a service is reachable. Keep request deadlines and implementation-level
throttling so aggressive callers cannot create a tight offline polling loop.

This applies to discovery streams. A getter cannot resolve cached data and later
reject the same promise; keep its existing `refresh` semantics. `{refresh:false}`
already reuses completed cached queries but still uses the network on cache misses.
Offline writes remain separate work.

Verify small/large cache replays, later network errors, deletion versus index
expiry, reader/schema/media isolation, concurrent invalidation, cancellation, and
bounded repeated polling before enabling this behavior.
