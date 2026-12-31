# @graffiti-garden/implementation-local

## 2.0.0

### Major Changes

- 79fd514: Remove the separate media API. Post files as ordinary objects with `{ value: { file, type: file.type }, channels: [] }`. Use `get` with `fileSchema()` from `@graffiti-garden/helper-files` to read a file and `delete` to remove it. In Vue, use `GraffitiGet` or `useGraffitiGet` with the same schema.

### Patch Changes

- 4b4cdb5: Use `format: "date-time"` in a JSON Schema to match RFC 3339 timestamps. Filter by range with `formatMinimum`, `formatMaximum`, `formatExclusiveMinimum` and `formatExclusiveMaximum`.
- Updated dependencies [4b4cdb5]
- Updated dependencies [79fd514]
  - @graffiti-garden/api@2.0.0
  - @graffiti-garden/wrapper-runtime-types@0.5.0

## 1.9.1

### Patch Changes

- 1e9de93: Like `get` and `delete`, `flush` now accepts either a URL or an object with a `url` property. You can pass the object returned by `post` or `delete` directly to `flush`.
  
  `sizeOf` now accepts `null` for the session.
- 7e3d439: Fix Node.js ESM imports of Graffiti Local, including the `/identity` and `/media` entry points.
- Updated dependencies [1e9de93]
- Updated dependencies [0bf737b]
  - @graffiti-garden/api@1.11.0
  - @graffiti-garden/wrapper-runtime-types@0.4.1

## 1.9.0

### Minor Changes

- 2a4cc53: Graffiti Local no longer exposes `preparePost` or `postPrepared`. If you used `@graffiti-garden/wrapper-outbox`, remove the wrapper and call `post` directly. The object is saved locally when `post` resolves.

### Patch Changes

- Updated dependencies [4636ee6]
  - @graffiti-garden/api@1.10.0

## 1.8.0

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

## 1.7.1

### Patch Changes

- d54b274: Add `graffitiToCBOR` and `cborToGraffiti` to the API for encoding and decoding Graffiti data with Blob byte strings. The encoder accepts an optional `maxBytes` limit on the complete DAG-CBOR encoding. Implementations and wrappers share the API's Blob read cache.
- Updated dependencies [d54b274]
  - @graffiti-garden/api@1.8.0

## 1.7.0

### Minor Changes

- 9ca50db: Allow nested `Blob` byte strings in object values. Use `GraffitiBytesJSONSchema` in get and discover queries to match and infer byte strings.
  
  Preserve byte strings in storage, discovery, synchronization, and guard prompts. Iframe RPC forwards immutable Blobs for objects and media without reading their bytes at each hop.
  
  The outbox preserves byte strings across reloads. Realtime peers exchange binary object messages in version 3 rooms.
  
  Graffiti Local opens a fresh version 2 database and stores all values as base64-encoded DAG-CBOR. Older objects and media stay in the previous database. Existing discovery cursors expire.
- 8e135ed: Add `flush(url, session)` to confirm a pending object write with storage. It resolves immediately when the session has no pending write at that URL. Failed writes remain available for retry.
  
  Permit object write methods to resolve after durable local acceptance, retaining their final URLs. Use flush before depending on object visibility to other devices. Media methods are unchanged. Local and the existing synchronous Decentralized implementation already persist before returning, so their flush completes immediately. The queued Decentralized implementation is a separate change.
  
  Forward flush through the runtime, synchronization, iframe RPC, and data-guard wrappers. Extend conformance tests to flush object changes before cross-instance reads.
- 6217372: Add a Graffiti outbox wrapper that saves object posts and deletions in Cache Storage before publishing them, with a one-second grace period by default. Pending writes survive refreshes and are reflected in reads and discovery. Pending posts retain their final URLs and can be canceled, including after a background failure. `flush(url, session)` publishes immediately and awaits confirmation. The browser's leave-page warning applies to overdue writes and explicit flushes in progress, allowing short-lived posts to be canceled during grace without prompting.
  
  Background publication failures retry automatically. Clarify the API contract: explicit flush failures throw the corresponding error and discard the pending write, reversing its optimistic view. Retrying requires posting or deleting the object again.
  
  Expose `preparePost` and `postPrepared` hooks on Local and Decentralized for use with the wrapper. Decentralized preparation returns the encoding result; publication allocates storage and cleans up failed attempts. Unwrapped implementations retain storage-confirmed writes. Media operations pass through unchanged.

### Patch Changes

- Updated dependencies [9ca50db]
- Updated dependencies [8e135ed]
- Updated dependencies [6217372]
  - @graffiti-garden/api@1.7.0
  - @graffiti-garden/byte-strings@0.1.0
  - @graffiti-garden/wrapper-runtime-types@0.3.0

## 1.6.0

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
  - @graffiti-garden/wrapper-runtime-types@0.2.1

## 1.5.0

### Minor Changes

- 8f7fc5e: Mark newly stored records with an internal `kind`: `object` or `media`. Object and media methods share storage but only access records of their own kind. This prevents an ordinary post from impersonating a media descriptor and keeps media backing records out of the object API. The public Graffiti API, object values, and media bytes are unchanged.
  
  The decentralized wire format uses `r: 0` for objects and `r: 1` for media in both stored records and inbox metadata.
  
  Existing records without a kind retain the legacy behavior; no migration or media rewriting is needed. Older decentralized clients reject the new internal field, so update clients and reload existing tabs before using newly written records. Updated readers revalidate kind-bearing records that older clients labeled invalid, so those saved labels do not leave data hidden after an upgrade. For Social.Wiki, deploy the updated hosted guard before the Social.Wiki update; the kernel and lenses access decentralized data through that guard.
- 75b02f0: Accept wrapper addendums on Graffiti object and media URLs. Lookups and deletions use the canonical URL before the first literal `?` or `#`, allowing wrappers to attach metadata without changing the Graffiti API. Encoded characters within URL components remain part of the identifier, and existing undecorated URLs keep working.
  
  The local implementation also honors `getMedia`'s `maxBytes: 0` limit instead of treating zero as an omitted limit, and preserves the original MIME type and parameters when decoding stored media.

## 1.4.0

### Minor Changes

- bc1b45b: - Return the masked original object in `continueDiscover` tombstones. This happens under the hood in implementations anyways and layers on top (e.g. syncrhonize) were doing in-memory caching to try to reverse it so they could correlate events. Now the agreement is explicit.
- bc1b45b: - Accept login options instead of a positional actor.
  - Login and logout accept a state option, which is echoed on its success or error event, including through login redirects.

### Patch Changes

- Updated dependencies [bc1b45b]
- Updated dependencies [bc1b45b]
  - @graffiti-garden/api@1.4.0
  - @graffiti-garden/wrapper-runtime-types@0.2.0

## 1.3.1

### Patch Changes

- c445cd7: Use an HTML dialog for local login while retaining the OAuth-like page reload.

## 1.3.0

### Minor Changes

- 32ccec9: Publish the packages from the consolidated monorepo with refreshed repository metadata, build tooling, and dependencies.
  
  Move runtime validation into its dedicated wrapper package, expand API conformance coverage, validate decentralized media size limits, and keep Vue component props reactive.

### Patch Changes

- Updated dependencies [32ccec9]
  - @graffiti-garden/api@1.3.0
