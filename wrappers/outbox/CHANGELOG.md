# @graffiti-garden/wrapper-outbox

## 0.3.0

### Minor Changes

- c4c8427: Add `graffiti.sizeOf(object, session?)` to measure a visible object or estimate its posted size from a draft. Blob payloads are counted without reading them.
  
  Move utility imports from `@graffiti-garden/api` to `@graffiti-garden/api/utilities`. The new standalone `objectSize(object)` function is also available there.
- bc81953: Add a per-object `maxSize` to object reads and discovery. Discovery defaults to 32 KiB and silently skips oversized objects and tombstones. Start a fresh discovery with a larger limit to include previously skipped objects. Direct reads are unlimited by default and throw `GraffitiErrorNotFound` when the object exceeds the requested limit. Both measure the object after masking, exactly as `graffiti.sizeOf` does.
  
  Realtime peers advertise their channel size limit and send metadata for oversized updates. A larger read can request the body while the sender still has it. This changes the realtime wire protocol, so peers need the same protocol version for live updates.

### Patch Changes

- Updated dependencies [c4c8427]
- Updated dependencies [bc81953]
  - @graffiti-garden/api@1.9.0
  - @graffiti-garden/wrapper-runtime-types@0.4.0

## 0.2.1

### Patch Changes

- d54b274: Add `graffitiToCBOR` and `cborToGraffiti` to the API for encoding and decoding Graffiti data with Blob byte strings. The encoder accepts an optional `maxBytes` limit on the complete DAG-CBOR encoding. Implementations and wrappers share the API's Blob read cache.
- Updated dependencies [d54b274]
  - @graffiti-garden/api@1.8.0

## 0.2.0

### Minor Changes

- 9ca50db: Allow nested `Blob` byte strings in object values. Use `GraffitiBytesJSONSchema` in get and discover queries to match and infer byte strings.
  
  Preserve byte strings in storage, discovery, synchronization, and guard prompts. Iframe RPC forwards immutable Blobs for objects and media without reading their bytes at each hop.
  
  The outbox preserves byte strings across reloads. Realtime peers exchange binary object messages in version 3 rooms.
  
  Graffiti Local opens a fresh version 2 database and stores all values as base64-encoded DAG-CBOR. Older objects and media stay in the previous database. Existing discovery cursors expire.
- 6217372: Add a Graffiti outbox wrapper that saves object posts and deletions in Cache Storage before publishing them, with a one-second grace period by default. Pending writes survive refreshes and are reflected in reads and discovery. Pending posts retain their final URLs and can be canceled, including after a background failure. `flush(url, session)` publishes immediately and awaits confirmation. The browser's leave-page warning applies to overdue writes and explicit flushes in progress, allowing short-lived posts to be canceled during grace without prompting.
  
  Background publication failures retry automatically. Clarify the API contract: explicit flush failures throw the corresponding error and discard the pending write, reversing its optimistic view. Retrying requires posting or deleting the object again.
  
  Expose `preparePost` and `postPrepared` hooks on Local and Decentralized for use with the wrapper. Decentralized preparation returns the encoding result; publication allocates storage and cleans up failed attempts. Unwrapped implementations retain storage-confirmed writes. Media operations pass through unchanged.

### Patch Changes

- 59e5284: Replace the experimental RealtimeRoom extra with the GraffitiRealtime wrapper, published under the same package name. Frequent Graffiti object operations share live updates through Trystero, with Nostr signaling, anonymous public discovery, and Graffiti proofs for actor authentication. Use Trystero's default servers or configure relays and ICE servers. Persistence, flush, and media operations remain with the supplied implementation.
  
  Keep live updates, cursors, and idle rooms short-lived and bounded. Pace empty polls for Vue autopoll and reduce storage polling during realtime activity. Clean up actor proofs on leave and after abandoned pages. Include a Vue cursor demo, API conformance tests, real Trystero connection tests, and Graffiti signaling as an unused example.
  
  Pause the outbox's remaining grace period while the page is hidden, without delaying explicit flushes. Propagate expired or revoked sessions from decentralized discovery, and avoid repeating remote cleanup for cached tombstones.
- Updated dependencies [9ca50db]
- Updated dependencies [8e135ed]
- Updated dependencies [6217372]
  - @graffiti-garden/api@1.7.0
  - @graffiti-garden/byte-strings@0.1.0
  - @graffiti-garden/wrapper-runtime-types@0.3.0
