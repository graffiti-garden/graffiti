# @graffiti-garden/wrapper-data-guard

## 0.6.0

### Minor Changes

- 79fd514: Remove the separate media API. Post files as ordinary objects with `{ value: { file, type: file.type }, channels: [] }`. Use `get` with `fileSchema()` from `@graffiti-garden/helper-files` to read a file and `delete` to remove it. In Vue, use `GraffitiGet` or `useGraffitiGet` with the same schema.

### Patch Changes

- Updated dependencies [4b4cdb5]
- Updated dependencies [79fd514]
  - @graffiti-garden/api@2.0.0
  - @graffiti-garden/wrapper-iframe-rpc@0.6.0

## 0.5.1

### Patch Changes

- 1e9de93: Like `get` and `delete`, `flush` now accepts either a URL or an object with a `url` property. You can pass the object returned by `post` or `delete` directly to `flush`.
  
  `sizeOf` now accepts `null` for the session.
- Updated dependencies [1e9de93]
- Updated dependencies [0bf737b]
  - @graffiti-garden/api@1.11.0
  - @graffiti-garden/wrapper-iframe-rpc@0.5.1

## 0.5.0

### Minor Changes

- c4c8427: Add `graffiti.sizeOf(object, session?)` to measure a visible object or estimate its posted size from a draft. Blob payloads are counted without reading them.
  
  Move utility imports from `@graffiti-garden/api` to `@graffiti-garden/api/utilities`. The new standalone `objectSize(object)` function is also available there.

### Patch Changes

- Updated dependencies [c4c8427]
- Updated dependencies [bc81953]
  - @graffiti-garden/api@1.9.0
  - @graffiti-garden/wrapper-iframe-rpc@0.5.0

## 0.4.0

### Minor Changes

- 8e135ed: Add `flush(url, session)` to confirm a pending object write with storage. It resolves immediately when the session has no pending write at that URL. Failed writes remain available for retry.
  
  Permit object write methods to resolve after durable local acceptance, retaining their final URLs. Use flush before depending on object visibility to other devices. Media methods are unchanged. Local and the existing synchronous Decentralized implementation already persist before returning, so their flush completes immediately. The queued Decentralized implementation is a separate change.
  
  Forward flush through the runtime, synchronization, iframe RPC, and data-guard wrappers. Extend conformance tests to flush object changes before cross-instance reads.

### Patch Changes

- 9ca50db: Allow nested `Blob` byte strings in object values. Use `GraffitiBytesJSONSchema` in get and discover queries to match and infer byte strings.
  
  Preserve byte strings in storage, discovery, synchronization, and guard prompts. Iframe RPC forwards immutable Blobs for objects and media without reading their bytes at each hop.
  
  The outbox preserves byte strings across reloads. Realtime peers exchange binary object messages in version 3 rooms.
  
  Graffiti Local opens a fresh version 2 database and stores all values as base64-encoded DAG-CBOR. Older objects and media stay in the previous database. Existing discovery cursors expire.
- Updated dependencies [9ca50db]
- Updated dependencies [8e135ed]
- Updated dependencies [6217372]
  - @graffiti-garden/api@1.7.0
  - @graffiti-garden/wrapper-iframe-rpc@0.4.0

## 0.3.4

### Patch Changes

- d0d0814: Reuse immutable object and media reads using the existing persistent inbox cache and native HTTP caching. Completed inbox queries remain reusable until invalidated or refreshed; storage responses allow browser caching for up to a year. Add `options.refresh`: getters reuse saved results by default; discovery and continuation refresh by default, with `refresh: false` allowing completed saved queries. Missing or incomplete results still fetch. Known deletions invalidate getters, verification stays fresh, and explicit Vue polls refresh. Remove Vue's separate image cache. Deploy clients that send explicit no-cache verification requests before the storage Worker enables long-lived responses.
- Updated dependencies [d0d0814]
  - @graffiti-garden/api@1.6.0

## 0.3.3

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
  - @graffiti-garden/wrapper-iframe-rpc@0.3.3

## 0.3.2

### Patch Changes

- 0f92eea: Remove the transitional getMedia envelope and return structured-cloned Blobs directly. Deploy hosts only after consumers support direct Blobs (iframe RPC 0.3.1), then update consumers to this release after hosts have migrated. File-only metadata remains local. Republish the data-guard browser bundle with the updated RPC client.
- Updated dependencies [0f92eea]
  - @graffiti-garden/wrapper-iframe-rpc@0.3.2

## 0.3.1

### Patch Changes

- f90526f: Offer saved accounts on the guard page when an embedding site needs cookie access, and preserve the chosen account on return without asking again. Disable account choices until their handles load.
  
  Return cancellations and failed logins to updated clients with a request-specific URL marker, avoiding cookie setup just to report failure. Preserve the original app URL and caller state; older clients keep the cookie-based return.
  
  Replace the connection alert with a nonblocking notice after 20 seconds, linking to the guard to check the connection. Remove the notice automatically when the guard responds.

## 0.3.0

### Minor Changes

- 75b02f0: Replace data-shape permissions with site-based access. Sites appear logged out until the user approves an identity; ordinary posts then need no further prompt. The guard stamps new objects with `value["via site"]`, allows creating sites and their parents to read and delete their data, and supports remembered cross-site read and delete decisions. Posts with `value["confirm with guard"]: true` require approval each time.
  
  Add `withGuardSource` for nested sites, site-specific logout that includes descendants, account selection in the permissions viewer, and deferred browser storage setup during login. Media provenance is stored in a `graffiti-guard` MIME parameter, with no additional objects or URL extensions. File bytes, size limits, and media-type matching are unchanged; the parameter is removed from Blobs returned to apps. Exact read approvals are retained in memory for the page session.
  
  Export `encodeGuardSiteId(path)` so embedding apps can expose synchronous site IDs using the same encoding as the guard's provenance stamps.
  
  Migration: previous permission rules are ignored. Apps must omit the reserved `via site` field when reposting values, and schemas should allow the added provenance property. Upgrade clients and the hosted guard together, and use `withGuardSource` when relaying to nested apps so identity events respect site access. Unstamped files follow the same unknown-origin rule as unstamped objects: the guard permits reading and deleting them without prompting, subject to the underlying actor and allowed-list checks. Deploy with the updated local/decentralized implementations: they preserve MIME parameters and keep new media records separate from ordinary posts. Files with no MIME type are stamped as `application/octet-stream`.

### Patch Changes

- Updated dependencies [75b02f0]
  - @graffiti-garden/wrapper-iframe-rpc@0.3.0

## 0.2.8

### Patch Changes

- bc1b45b: - Accept login options instead of a positional actor.
  - Login and logout accept a state option, which is echoed on its success or error event, including through login redirects.
- Updated dependencies [bc1b45b]
- Updated dependencies [bc1b45b]
  - @graffiti-garden/api@1.4.0
  - @graffiti-garden/wrapper-iframe-rpc@0.2.0

## 0.2.7

### Patch Changes

- d905b62: Improve keyboard and screen reader access in Graffiti login, data guard prompts, media previews, and permission management. Add an optional accessible name for modal dialogs.

## 0.2.6

### Patch Changes

- af8e732: Keep the application in Back-button history when login, account creation, handle recovery, or cookie setup begins, while replacing temporary guard and OAuth pages.

## 0.2.5

### Patch Changes

- d4108bd: Replace login navigation history entries so the browser Back button does not return to the login flow after an app resumes.

## 0.2.4

### Patch Changes

- 55e0021: Size permission prompts to the small viewport so mobile browser controls do not cut off the bottom of the dialog.

## 0.2.3

### Patch Changes

- 527ea56: Put data guard requests in hash rather than query parameters to avoid URI length issues.

## 0.2.2

### Patch Changes

- 662af40: Improve cookie setup on browsers with cross-site tracking protection by guiding users through the required confirmation steps, automatically opening first-party setup, and preserving clear retry and recovery paths.

## 0.2.1

### Patch Changes

- 6144629: Add a guided first-party setup flow for browsers that silently reject embedded cookie access, then return users to the application to continue.

## 0.2.0

### Minor Changes

- 3af1e90: Store remembered permissions as private Graffiti objects so they remain available across browser storage partitions and can be reviewed in the audit panel.
  
  Improve permission prompts and auditing with clearer data previews, exact and remembered decisions, site-wide blocking, request progress, active-page filtering, and a streamlined Graffiti-branded interface. Replace the imperative `audit()` helper with `auditUrl()`, which returns a link to the relevant audit panel.
