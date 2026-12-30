---
"@graffiti-garden/api": major
"@graffiti-garden/implementation-local": major
"@graffiti-garden/implementation-decentralized": minor
"@graffiti-garden/wrapper-runtime-types": minor
"@graffiti-garden/wrapper-synchronize": major
"@graffiti-garden/wrapper-iframe-rpc": minor
"@graffiti-garden/wrapper-data-guard": minor
"@graffiti-garden/wrapper-realtime": minor
"@graffiti-garden/wrapper-vue": major
---

Remove the separate media API. Post files as ordinary objects with `{ value: { file, type: file.type }, channels: [] }`. Use `get` with `fileSchema()` from `@graffiti-garden/helper-files` to read a file and `delete` to remove it. In Vue, use `GraffitiGet` or `useGraffitiGet` with the same schema.
