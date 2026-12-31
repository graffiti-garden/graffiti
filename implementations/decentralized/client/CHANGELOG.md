# @graffiti-garden/implementation-decentralized

## 0.10.0

### Minor Changes

- 4b4cdb5: Use `format: "date-time"` in a JSON Schema to match RFC 3339 timestamps. Filter by range with `formatMinimum`, `formatMaximum`, `formatExclusiveMinimum` and `formatExclusiveMaximum`.
- 79fd514: Remove the separate media API. Post files as ordinary objects with `{ value: { file, type: file.type }, channels: [] }`. Use `get` with `fileSchema()` from `@graffiti-garden/helper-files` to read a file and `delete` to remove it. In Vue, use `GraffitiGet` or `useGraffitiGet` with the same schema.

### Patch Changes

- 59aa004: Move “Log in with handle” to the account provider dropdown and remember the selected provider or handle login across visits.
- Updated dependencies [4b4cdb5]
- Updated dependencies [59aa004]
- Updated dependencies [79fd514]
  - @graffiti-garden/api@2.0.0
  - @graffiti-garden/modal@1.2.1
  - @graffiti-garden/wrapper-runtime-types@0.5.0

## 0.9.1

### Patch Changes

- 1e9de93: Like `get` and `delete`, `flush` now accepts either a URL or an object with a `url` property. You can pass the object returned by `post` or `delete` directly to `flush`.
  
  `sizeOf` now accepts `null` for the session.
- Updated dependencies [1e9de93]
- Updated dependencies [0bf737b]
  - @graffiti-garden/api@1.11.0
  - @graffiti-garden/wrapper-runtime-types@0.4.1

## 0.9.0

### Minor Changes

- b388853: The decentralized client now includes an outbox. Remove `@graffiti-garden/wrapper-outbox` and call `post` directly. The client no longer exposes `preparePost`, `postPrepared` or `GraffitiDecentralizedPreparedPost`.
  
  Use `flush(url, session)` to confirm delivery or retry a failed flush. Set `gracePeriod` in milliseconds to give users time to cancel a post before publication. It defaults to zero.
  
  Users can choose an account through their account provider or log in with a handle. If you set `identityCreatorEndpoint`, replace it with `defaultAccountProviderEndpoint` and supply the provider's base URL (for example, `https://graffiti.actor`).
  
  The storage record and inbox message formats have changed. Existing deployments must migrate their data and internal object URLs before switching clients. Start a fresh discovery after upgrading.

### Patch Changes

- Updated dependencies [4636ee6]
  - @graffiti-garden/api@1.10.0

## 0.8.0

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

## 0.7.1

### Patch Changes

- d54b274: Add `graffitiToCBOR` and `cborToGraffiti` to the API for encoding and decoding Graffiti data with Blob byte strings. The encoder accepts an optional `maxBytes` limit on the complete DAG-CBOR encoding. Implementations and wrappers share the API's Blob read cache.
- Updated dependencies [d54b274]
  - @graffiti-garden/api@1.8.0

## 0.7.0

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

- fa8c04f: Make unpinning best effort: clean up known announcements without extra inbox scans, cleanup retries, or compensation for pins completing after deletion. Attempt cleanup on a fresh pinned announcement's storage 404. Keep validation and retries that retain valid objects unchanged.
- 471bdb7: Expire successful DID lookups after one hour so clients learn rotated service endpoints. Concurrent lookups still share one request, failures remain retryable, and storage errors do not bypass the DID cache.
- 05b4619: Report object validation failures and temporary DID/storage read failures as discovery errors while continuing the same inbox. Advance discovery checkpoints while retaining announcements once in a shared message store; Graffiti keeps reader-scoped verification metadata and retry references. Later polls retry only due reads with capped backoff, without replaying healthy results or waiting for retry timers. Temporary failures never mark objects invalid or deleted. Verification and getter caching no longer depend on inbox labels or private HTTP-client caches. Single-object get and delete operations propagate read errors. The public API is unchanged; older discovery cursors expire and must be restarted.
- bc381cf: Recheck verified object storage on explicit get/getMedia refreshes. Detect deletion even if its inbox announcement was lost, and report transient read failures without discarding the cached object.
- 8f23383: Decode inbox query and export responses in the HTTP service. Apply the existing initial-page failure throttle to interrupted bodies, invalid CBOR, and malformed responses as well as request failures, preventing rapid polling loops without advancing the cached cursor.
- 8d6c71f: Accept the authenticated account's pin status (`p`) in inbox query/export results. Keep this account-specific metadata out of the shared announcement cache. Servers always return the new field; deploy only after clients accept it, since older clients reject unknown fields. Automatic pinning and the public Graffiti API are unchanged.
- 04e50d3: Isolate missing entries in automatic pin batches so they cannot prevent healthy entries from being pinned. Transport failures still defer remaining work to later discovery calls.
- 22c49d0: Render confirmed deletions from a verified announcement matching the discovery schema, even when an earlier cached copy omitted channels.
- bfe4723: Back up saved browser logins in Secure, partitioned cookies so a site can restore
  the same login after Safari discards iframe localStorage, without requesting
  cross-site cookie access again. Shared cookies still propagate logout when
  available, and unauthorized responses clear the saved copy as before.
  
  Keep localStorage for HTTP, blocked cookies, and records exceeding the cookie size
  limit. Oversized replacements invalidate the old cookie rather than restoring
  stale credentials. No server or public API changes are required.
- d69651a: Store discovery history and verification state in the Cache API so Safari can
  retain them when it discards iframe IndexedDB on browser exit. Cached records
  remain partitioned by embedding site. Web Locks preserve concurrent update
  ordering, with in-memory storage when browser caching is unavailable.
  
  Existing IndexedDB caches are not migrated; the first read refetches the data.
  Public APIs, servers, and the data guard are unchanged.
- 65fdf9b: Automatically pin validated personal-inbox messages in batches. Fresh pin-status hints avoid redundant requests without being cached. Failed pins are reported without hiding verified objects and retried on later discoveries using the existing capped backoff. Shared-inbox readers do not sponsor other authors' messages. Older discovery cursors expire; the public Graffiti API is unchanged.
  
  After a pin request fails, defer remaining pin batches to later polls. Pin failures during `get()` are logged without failing a successful read; they can be attempted again when the object is rediscovered.
- fd06fe5: Await the author's personal and shared inbox pins before publishing objects or media. Failed required sends or pins trigger best-effort cleanup of pins and uploaded data. Sending to other actors' personal inboxes remains unauthenticated and best effort. Requires inbox servers with pin/unpin support; the public Graffiti API is unchanged.
- 59e5284: Replace the experimental RealtimeRoom extra with the GraffitiRealtime wrapper, published under the same package name. Frequent Graffiti object operations share live updates through Trystero, with Nostr signaling, anonymous public discovery, and Graffiti proofs for actor authentication. Use Trystero's default servers or configure relays and ICE servers. Persistence, flush, and media operations remain with the supplied implementation.
  
  Keep live updates, cursors, and idle rooms short-lived and bounded. Pace empty polls for Vue autopoll and reduce storage polling during realtime activity. Clean up actor proofs on leave and after abandoned pages. Include a Vue cursor demo, API conformance tests, real Trystero connection tests, and Graffiti signaling as an unused example.
  
  Pause the outbox's remaining grace period while the page is hidden, without delaying explicit flushes. Propagate expired or revoked sessions from decentralized discovery, and avoid repeating remote cleanup for cached tombstones.
- 9e1c0f4: Remove obsolete announcement-location metadata and message-ID deletion hints after
  the server data migration. Reset cached announcements, query histories,
  verification state, and discovery cursors so reads use the migrated entries.
- 44fdf03: Remove legacy inbox label and single-message operations. Query/export retain pin status and accept older server envelopes during rollout. Old inbox caches expire; the public Graffiti API is unchanged.
- a0758bc: Skip the redundant recipient announcement when an object's author is included in its allowed list. The author still receives the complete announcement with all access tickets, avoiding an extra copy that fails validation.
- 5861a2e: Stop posting advisory inbox labels during verification. Validation, deletion evidence, and automatic pinning remain local protocol responsibilities.
- 6b50468: Bound small storage validation requests, including response bodies, to 30 seconds. Apply streaming byte limits to batched responses as well as individual reads, preserving compressed-body support and the existing large-media read policy.
- 423abd4: Attempt to release pins for verified deleted storage locations, and publish deletion hints without retaining original announcement IDs. Pin cleanup is best effort.
- 11939ff: Verify deletion hints against previously validated announcements, defer checks until discovery completes, and retry temporary failures without losing inbox progress.
- Updated dependencies [9ca50db]
- Updated dependencies [8e135ed]
- Updated dependencies [6217372]
  - @graffiti-garden/api@1.7.0
  - @graffiti-garden/byte-strings@0.1.0
  - @graffiti-garden/wrapper-runtime-types@0.3.0

## 0.6.1

### Patch Changes

- 8032f26: Handle prefetched discovery and queued validation rejections immediately, while propagating errors only when consumed. Fatal schema/cursor errors and inbox failures still terminate discovery; ordinary endpoint failures remain stream errors.
- 0a51182: Preserve the original query schema when continuing discovery after an inbox fails. Older cursors without a schema now expire and require fresh discovery.

## 0.6.0

### Minor Changes

- d0d0814: Reuse immutable object and media reads using the existing persistent inbox cache and native HTTP caching. Completed inbox queries remain reusable until invalidated or refreshed; storage responses allow browser caching for up to a year. Add `options.refresh`: getters reuse saved results by default; discovery and continuation refresh by default, with `refresh: false` allowing completed saved queries. Missing or incomplete results still fetch. Known deletions invalidate getters, verification stays fresh, and explicit Vue polls refresh. Remove Vue's separate image cache. Deploy clients that send explicit no-cache verification requests before the storage Worker enables long-lived responses.

### Patch Changes

- Updated dependencies [d0d0814]
  - @graffiti-garden/api@1.6.0
  - @graffiti-garden/wrapper-runtime-types@0.2.2

## 0.5.0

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

## 0.4.3

### Patch Changes

- 808cf98: Flush partial storage batches with a zero-delay timer to avoid Chromium's timer throttling in hidden guard iframes. Reads queued before the callback still share a batch, though requests arriving across separate tasks may form smaller batches.

## 0.4.2

### Patch Changes

- fabfede: Read cached inbox messages in bounded IndexedDB transactions to reduce replay overhead for large query histories.

## 0.4.1

### Patch Changes

- 504a32a: Reuse exact channel-attestation verification results across objects, including false results, with bounded retention and concurrent request sharing. Existing storage, object-content, channel and private-recipient validation is preserved.
- 99a39f0: Send inbox query and export cursors, and storage bucket export cursors, in CBOR
  bodies at stable POST endpoints so browsers can reuse CORS preflights. Clients
  require a server that accepts body cursors. Authentication, cursor errors and
  rate limits are unchanged. Storage bucket export now uses POST instead of GET.

## 0.4.0

### Minor Changes

- 163698e: Keep a local copy of browser logins so an embedding site can restore the same login without renewed cookie access or a startup network request. Clear the saved copy when an authenticated request reports that the login is no longer valid, and report logout when importing a different login for the same actor.
  
  Continue checking shared cookies on each operation where they are available, so logout propagates locally without waiting for a server rejection. Remove stale local copies when observing shared-cookie logout.
  
  No server changes are required.

## 0.3.0

### Minor Changes

- 8f7fc5e: Mark newly stored records with an internal `kind`: `object` or `media`. Object and media methods share storage but only access records of their own kind. This prevents an ordinary post from impersonating a media descriptor and keeps media backing records out of the object API. The public Graffiti API, object values, and media bytes are unchanged.
  
  The decentralized wire format uses `r: 0` for objects and `r: 1` for media in both stored records and inbox metadata.
  
  Existing records without a kind retain the legacy behavior; no migration or media rewriting is needed. Older decentralized clients reject the new internal field, so update clients and reload existing tabs before using newly written records. Updated readers revalidate kind-bearing records that older clients labeled invalid, so those saved labels do not leave data hidden after an upgrade. For Social.Wiki, deploy the updated hosted guard before the Social.Wiki update; the kernel and lenses access decentralized data through that guard.
- 75b02f0: Accept wrapper addendums on Graffiti object and media URLs. Lookups and deletions use the canonical URL before the first literal `?` or `#`, allowing wrappers to attach metadata without changing the Graffiti API. Encoded characters within URL components remain part of the identifier, and existing undecorated URLs keep working.
  
  The local implementation also honors `getMedia`'s `maxBytes: 0` limit instead of treating zero as an omitted limit, and preserves the original MIME type and parameters when decoding stored media.

## 0.2.0

### Minor Changes

- bc1b45b: - Return the masked original object in `continueDiscover` tombstones. This happens under the hood in implementations anyways and layers on top (e.g. syncrhonize) were doing in-memory caching to try to reverse it so they could correlate events. Now the agreement is explicit.
- bc1b45b: - Accept login options instead of a positional actor.
  - Login and logout accept a state option, which is echoed on its success or error event, including through login redirects.

### Patch Changes

- Updated dependencies [bc1b45b]
- Updated dependencies [bc1b45b]
  - @graffiti-garden/api@1.4.0
  - @graffiti-garden/wrapper-runtime-types@0.2.0

## 0.1.8

### Patch Changes

- d905b62: Improve keyboard and screen reader access in Graffiti login, data guard prompts, media previews, and permission management. Add an optional accessible name for modal dialogs.
- Updated dependencies [d905b62]
  - @graffiti-garden/modal@1.2.0

## 0.1.7

### Patch Changes

- d1c0a93: Replace the guard's temporary login entry when opening account creation or handle recovery, while preserving app history for direct clients.

## 0.1.6

### Patch Changes

- af8e732: Keep the application in Back-button history when login, account creation, handle recovery, or cookie setup begins, while replacing temporary guard and OAuth pages.

## 0.1.5

### Patch Changes

- d4108bd: Replace login navigation history entries so the browser Back button does not return to the login flow after an app resumes.

## 0.1.4

### Patch Changes

- 0373b56: Release inbox query locks after each cached page so an open discovery stream does not block other tabs. Bound stalled inbox requests and lock waits, and handle background labeling failures.
  
  Allow synchronization listeners to close while waiting for updates, and close Vue discovery and synchronization streams independently.

## 0.1.3

### Patch Changes

- 3ce161f: Let people who forgot their handle choose a Graffiti provider and log in with a passkey.
- a87f397: Remember the last logged-in handle in localStorage instead of saving a placeholder password.

## 0.1.2

### Patch Changes

- 5fe01ce: Batch same-bucket storage verification reads during discover to reduce network requests, with an ordinary GET fallback for bucket servers that do not support batches.

## 0.1.1

### Patch Changes

- 1057536: Speed up decentralized discovery by coalescing simultaneous DID resolutions, allowing 128 concurrent object checks, prefetching inbox pages, and writing fetched messages to IndexedDB in batches.

## 0.1.0

### Minor Changes

- 32ccec9: Publish the packages from the consolidated monorepo with refreshed repository metadata, build tooling, and dependencies.
  
  Move runtime validation into its dedicated wrapper package, expand API conformance coverage, validate decentralized media size limits, and keep Vue component props reactive.

### Patch Changes

- Updated dependencies [32ccec9]
  - @graffiti-garden/api@1.3.0
  - @graffiti-garden/modal@1.1.0
