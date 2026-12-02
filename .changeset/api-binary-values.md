---
"@graffiti-garden/api": minor
"@graffiti-garden/byte-strings": minor
"@graffiti-garden/implementation-local": minor
"@graffiti-garden/implementation-decentralized": minor
"@graffiti-garden/wrapper-iframe-rpc": minor
"@graffiti-garden/wrapper-synchronize": patch
"@graffiti-garden/wrapper-data-guard": patch
"@graffiti-garden/wrapper-vue": patch
---

Allow nested `Blob` byte strings in object values. Use `GraffitiBytesJSONSchema` in get and discover queries to match and infer byte strings.

Preserve byte strings in storage, discovery, synchronization, and guard prompts. Iframe RPC forwards immutable Blobs for objects and media without reading their bytes at each hop.

Graffiti Local opens a fresh version 2 database and stores all values as base64-encoded DAG-CBOR. Older objects and media stay in the previous database. Existing discovery cursors expire.
