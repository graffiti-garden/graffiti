---
"@graffiti-garden/implementation-local": minor
---

Graffiti Local no longer exposes `preparePost` or `postPrepared`. If you used `@graffiti-garden/wrapper-outbox`, remove the wrapper and call `post` directly. The object is saved locally when `post` resolves.
