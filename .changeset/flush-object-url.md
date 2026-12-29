---
"@graffiti-garden/api": minor
"@graffiti-garden/wrapper-runtime-types": patch
"@graffiti-garden/implementation-local": patch
"@graffiti-garden/implementation-decentralized": patch
"@graffiti-garden/wrapper-realtime": patch
"@graffiti-garden/wrapper-iframe-rpc": patch
"@graffiti-garden/wrapper-data-guard": patch
---

Like `get` and `delete`, `flush` now accepts either a URL or an object with a `url` property. You can pass the object returned by `post` or `delete` directly to `flush`.

`sizeOf` now accepts `null` for the session.
