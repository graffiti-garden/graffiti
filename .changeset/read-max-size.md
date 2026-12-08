---
"@graffiti-garden/api": minor
"@graffiti-garden/implementation-local": minor
"@graffiti-garden/implementation-decentralized": minor
"@graffiti-garden/wrapper-runtime-types": patch
"@graffiti-garden/wrapper-iframe-rpc": patch
"@graffiti-garden/wrapper-outbox": minor
"@graffiti-garden/wrapper-realtime": minor
"@graffiti-garden/wrapper-synchronize": minor
"@graffiti-garden/wrapper-vue": minor
---

Add a per-object `maxSize` to object reads and discovery. Discovery defaults to 32 KiB and silently skips oversized objects and tombstones. Start a fresh discovery with a larger limit to include previously skipped objects. Direct reads are unlimited by default and throw `GraffitiErrorNotFound` when the object exceeds the requested limit. Both measure the object after masking, exactly as `graffiti.sizeOf` does.

Realtime peers advertise their channel size limit and send metadata for oversized updates. A larger read can request the body while the sender still has it. This changes the realtime wire protocol, so peers need the same protocol version for live updates.
