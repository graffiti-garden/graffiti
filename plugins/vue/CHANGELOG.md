# @graffiti-garden/wrapper-vue

## 2.0.0

### Major Changes

- 79fd514: Remove the separate media API. Post files as ordinary objects with `{ value: { file, type: file.type }, channels: [] }`. Use `get` with `fileSchema()` from `@graffiti-garden/helper-files` to read a file and `delete` to remove it. In Vue, use `GraffitiGet` or `useGraffitiGet` with the same schema.

### Patch Changes

- Updated dependencies [4b4cdb5]
- Updated dependencies [79fd514]
  - @graffiti-garden/api@2.0.0
  - @graffiti-garden/wrapper-synchronize@2.0.0

## 1.6.1

### Patch Changes

- 2a5060c: Allow a watcher to call `poll()` as soon as `isFirstPoll` becomes `false`.
- Updated dependencies [1e9de93]
- Updated dependencies [0bf737b]
  - @graffiti-garden/api@1.11.0

## 1.6.0

### Minor Changes

- bc81953: Add a per-object `maxSize` to object reads and discovery. Discovery defaults to 32 KiB and silently skips oversized objects and tombstones. Start a fresh discovery with a larger limit to include previously skipped objects. Direct reads are unlimited by default and throw `GraffitiErrorNotFound` when the object exceeds the requested limit. Both measure the object after masking, exactly as `graffiti.sizeOf` does.
  
  Realtime peers advertise their channel size limit and send metadata for oversized updates. A larger read can request the body while the sender still has it. This changes the realtime wire protocol, so peers need the same protocol version for live updates.

### Patch Changes

- c4c8427: Add `graffiti.sizeOf(object, session?)` to measure a visible object or estimate its posted size from a draft. Blob payloads are counted without reading them.
  
  Move utility imports from `@graffiti-garden/api` to `@graffiti-garden/api/utilities`. The new standalone `objectSize(object)` function is also available there.
- Updated dependencies [c4c8427]
- Updated dependencies [bc81953]
  - @graffiti-garden/api@1.9.0
  - @graffiti-garden/wrapper-synchronize@1.7.0

## 1.5.2

### Patch Changes

- 9ca50db: Allow nested `Blob` byte strings in object values. Use `GraffitiBytesJSONSchema` in get and discover queries to match and infer byte strings.
  
  Preserve byte strings in storage, discovery, synchronization, and guard prompts. Iframe RPC forwards immutable Blobs for objects and media without reading their bytes at each hop.
  
  The outbox preserves byte strings across reloads. Realtime peers exchange binary object messages in version 3 rooms.
  
  Graffiti Local opens a fresh version 2 database and stores all values as base64-encoded DAG-CBOR. Older objects and media stay in the previous database. Existing discovery cursors expire.
- Updated dependencies [9ca50db]
- Updated dependencies [8e135ed]
- Updated dependencies [6217372]
  - @graffiti-garden/api@1.7.0
  - @graffiti-garden/wrapper-synchronize@1.6.0

## 1.5.1

### Patch Changes

- d0d0814: Reuse immutable object and media reads using the existing persistent inbox cache and native HTTP caching. Completed inbox queries remain reusable until invalidated or refreshed; storage responses allow browser caching for up to a year. Add `options.refresh`: getters reuse saved results by default; discovery and continuation refresh by default, with `refresh: false` allowing completed saved queries. Missing or incomplete results still fetch. Known deletions invalidate getters, verification stays fresh, and explicit Vue polls refresh. Remove Vue's separate image cache. Deploy clients that send explicit no-cache verification requests before the storage Worker enables long-lived responses.
- Updated dependencies [d0d0814]
  - @graffiti-garden/api@1.6.0

## 1.5.0

### Minor Changes

- f48eb26: Accept `{ session }` options in `get`, `getMedia`, `discover`, `continueDiscover`,
  and synchronization helpers. Vue read composables accept options with reactive fields,
  with `autopoll` moved into the discovery options. Legacy positional sessions (identified
  by a top-level `actor`) and the fourth Vue autopoll argument remain supported.
  
  Update implementations and deployed RPC/data-guard hosts before switching callers
  to the options form. Existing callers can keep using positional sessions throughout
  that rollout. The shared `normalizeGraffitiReadOptions` API utility handles both
  forms. Renderless Vue component props and caching behavior are unchanged.

### Patch Changes

- Updated dependencies [f48eb26]
  - @graffiti-garden/api@1.5.0
  - @graffiti-garden/wrapper-synchronize@1.5.0

## 1.4.5

### Patch Changes

- 2dc3386: Flush pending discovery updates when a poll completes, while retaining the 50 ms batching window for streamed results. Dependent queries no longer wait for the remainder of that window, and canceled discoveries clear their pending update timer.

## 1.4.4

### Patch Changes

- f6b4ad4: Preserve updates received while a synchronization listener's schema is compiling, and clean up pending listeners on cancellation or compilation failure.
  
  Republish the Vue browser bundle so its embedded synchronization wrapper includes the fix.
- Updated dependencies [f6b4ad4]
  - @graffiti-garden/wrapper-synchronize@1.4.1

## 1.4.3

### Patch Changes

- d905b62: Improve keyboard and screen reader access in Graffiti login, data guard prompts, media previews, and permission management. Add an optional accessible name for modal dialogs.

## 1.4.2

### Patch Changes

- 0373b56: Release inbox query locks after each cached page so an open discovery stream does not block other tabs. Bound stalled inbox requests and lock waits, and handle background labeling failures.
  
  Allow synchronization listeners to close while waiting for updates, and close Vue discovery and synchronization streams independently.
- 5c35a50: Reuse recently loaded images across `useGraffitiGetMedia` instances, while letting `poll()` fetch fresh media.
- Updated dependencies [0373b56]
  - @graffiti-garden/wrapper-synchronize@1.3.2

## 1.4.1

### Patch Changes

- 7196fe2: Use a native download link for media fallback instead of navigating the document to its blob URL.

## 1.4.0

### Minor Changes

- 4f190db: Expose whole-discovery failures through `error`, keep the initial loading state until discovery completes, and make overlapping Get and Discover polls wait for the active poll.

## 1.3.1

### Patch Changes

- e3d3846: Expose errors from Vue object, media, and identity lookups through composable refs and component slots instead of console logs. Failed lookups resolve to `null`; not-found results leave `error` as `null`.

## 1.3.0

### Minor Changes

- 32ccec9: Publish the packages from the consolidated monorepo with refreshed repository metadata, build tooling, and dependencies.
  
  Move runtime validation into its dedicated wrapper package, expand API conformance coverage, validate decentralized media size limits, and keep Vue component props reactive.

### Patch Changes

- Updated dependencies [32ccec9]
  - @graffiti-garden/api@1.3.0
  - @graffiti-garden/wrapper-synchronize@1.3.0
