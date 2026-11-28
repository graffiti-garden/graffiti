---
"@graffiti-garden/api": minor
"@graffiti-garden/wrapper-outbox": minor
"@graffiti-garden/implementation-local": minor
"@graffiti-garden/implementation-decentralized": minor
---

Add a Graffiti outbox wrapper that saves object posts in Cache Storage before publishing them, with a one-second grace period by default. Pending posts retain their final URLs across retries and refreshes, appear in reads and discovery, and can be canceled before uploading starts. `flush(url, session)` publishes immediately and awaits confirmation. Pending writes also request the browser's leave-page warning.

Background publication failures retry automatically. Clarify the API contract: explicit flush failures retain the pending write for another explicit flush, but stop automatic retries. The outbox preserves that decision across tabs and refreshes.

Expose `preparePost` and `postPrepared` hooks on Local and Decentralized for use with the wrapper. Unwrapped implementations retain storage-confirmed writes. Media operations and deletion of published objects remain delegated to the underlying implementation.
