# @graffiti-garden/wrapper-runtime-types

## 0.5.0

### Minor Changes

- 79fd514: Remove the separate media API. Post files as ordinary objects with `{ value: { file, type: file.type }, channels: [] }`. Use `get` with `fileSchema()` from `@graffiti-garden/helper-files` to read a file and `delete` to remove it. In Vue, use `GraffitiGet` or `useGraffitiGet` with the same schema.

### Patch Changes

- Updated dependencies [4b4cdb5]
- Updated dependencies [79fd514]
  - @graffiti-garden/api@2.0.0

## 0.4.1

### Patch Changes

- 1e9de93: Like `get` and `delete`, `flush` now accepts either a URL or an object with a `url` property. You can pass the object returned by `post` or `delete` directly to `flush`.
  
  `sizeOf` now accepts `null` for the session.
- Updated dependencies [1e9de93]
- Updated dependencies [0bf737b]
  - @graffiti-garden/api@1.11.0

## 0.4.0

### Minor Changes

- c4c8427: Add `graffiti.sizeOf(object, session?)` to measure a visible object or estimate its posted size from a draft. Blob payloads are counted without reading them.
  
  Move utility imports from `@graffiti-garden/api` to `@graffiti-garden/api/utilities`. The new standalone `objectSize(object)` function is also available there.

### Patch Changes

- bc81953: Add a per-object `maxSize` to object reads and discovery. Discovery defaults to 32 KiB and silently skips oversized objects and tombstones. Start a fresh discovery with a larger limit to include previously skipped objects. Direct reads are unlimited by default and throw `GraffitiErrorNotFound` when the object exceeds the requested limit. Both measure the object after masking, exactly as `graffiti.sizeOf` does.
  
  Realtime peers advertise their channel size limit and send metadata for oversized updates. A larger read can request the body while the sender still has it. This changes the realtime wire protocol, so peers need the same protocol version for live updates.
- Updated dependencies [c4c8427]
- Updated dependencies [bc81953]
  - @graffiti-garden/api@1.9.0

## 0.3.0

### Minor Changes

- 8e135ed: Add `flush(url, session)` to confirm a pending object write with storage. It resolves immediately when the session has no pending write at that URL. Failed writes remain available for retry.
  
  Permit object write methods to resolve after durable local acceptance, retaining their final URLs. Use flush before depending on object visibility to other devices. Media methods are unchanged. Local and the existing synchronous Decentralized implementation already persist before returning, so their flush completes immediately. The queued Decentralized implementation is a separate change.
  
  Forward flush through the runtime, synchronization, iframe RPC, and data-guard wrappers. Extend conformance tests to flush object changes before cross-instance reads.

### Patch Changes

- Updated dependencies [9ca50db]
- Updated dependencies [8e135ed]
- Updated dependencies [6217372]
  - @graffiti-garden/api@1.7.0

## 0.2.2

### Patch Changes

- d0d0814: Reuse immutable object and media reads using the existing persistent inbox cache and native HTTP caching. Completed inbox queries remain reusable until invalidated or refreshed; storage responses allow browser caching for up to a year. Add `options.refresh`: getters reuse saved results by default; discovery and continuation refresh by default, with `refresh: false` allowing completed saved queries. Missing or incomplete results still fetch. Known deletions invalidate getters, verification stays fresh, and explicit Vue polls refresh. Remove Vue's separate image cache. Deploy clients that send explicit no-cache verification requests before the storage Worker enables long-lived responses.
- Updated dependencies [d0d0814]
  - @graffiti-garden/api@1.6.0

## 0.2.1

### Patch Changes

- f48eb26: Accept `{ session }` options in `get`, `getMedia`, `discover`, `continueDiscover`,
  and synchronization helpers. Vue read composables accept options with reactive fields,
  with `autopoll` moved into the discovery options. Legacy positional sessions (identified
  by a top-level `actor`) and the fourth Vue autopoll argument remain supported.
  
  Update implementations and deployed RPC/data-guard hosts before switching callers
  to the options form. Existing callers can keep using positional sessions throughout
  that rollout. The shared `normalizeGraffitiReadOptions` API utility handles both
  forms. Renderless Vue component props and caching behavior are unchanged.
- Updated dependencies [f48eb26]
  - @graffiti-garden/api@1.5.0

## 0.2.0

### Minor Changes

- bc1b45b: - Accept login options instead of a positional actor.
  - Login and logout accept a state option, which is echoed on its success or error event, including through login redirects.

### Patch Changes

- Updated dependencies [bc1b45b]
- Updated dependencies [bc1b45b]
  - @graffiti-garden/api@1.4.0
