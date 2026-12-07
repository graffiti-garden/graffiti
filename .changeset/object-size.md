---
"@graffiti-garden/api": minor
"@graffiti-garden/implementation-local": minor
"@graffiti-garden/implementation-decentralized": minor
"@graffiti-garden/wrapper-runtime-types": minor
"@graffiti-garden/wrapper-outbox": minor
"@graffiti-garden/wrapper-synchronize": minor
"@graffiti-garden/wrapper-iframe-rpc": minor
"@graffiti-garden/wrapper-data-guard": minor
"@graffiti-garden/wrapper-vue": patch
---

Add `graffiti.objectSize(object, session?)` to measure a visible object or estimate its posted size from a draft. Blob payloads are counted without reading them.

Move utility imports from `@graffiti-garden/api` to `@graffiti-garden/api/utilities`. The new standalone `objectSize(object)` function is also available there.
