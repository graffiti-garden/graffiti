---
"@graffiti-garden/api": minor
"@graffiti-garden/implementation-local": patch
"@graffiti-garden/implementation-decentralized": patch
"@graffiti-garden/wrapper-outbox": patch
"@graffiti-garden/realtime": patch
---

Add `graffitiToCBOR` and `cborToGraffiti` to the API for encoding and decoding Graffiti data with Blob byte strings. The encoder accepts an optional `maxBytes` limit on the complete DAG-CBOR encoding. Implementations and wrappers share the API's Blob read cache.
