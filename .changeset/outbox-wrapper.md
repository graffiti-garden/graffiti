---
"@graffiti-garden/api": minor
"@graffiti-garden/wrapper-outbox": minor
"@graffiti-garden/implementation-local": minor
"@graffiti-garden/implementation-decentralized": minor
---

Add a Graffiti outbox wrapper that saves object posts in Cache Storage before publishing them, with a one-second grace period by default. Pending posts retain their final URLs across retries and refreshes, appear in reads and discovery, and can be canceled, including after a background failure. `flush(url, session)` publishes immediately and awaits confirmation. The browser's leave-page warning applies to overdue posts and explicit writes in progress, allowing short-lived posts to be canceled during grace without prompting.

Background publication failures retry automatically. Clarify the API contract: explicit flush failures throw the corresponding error and discard the pending write. Retrying requires posting or deleting the object again.

Expose `preparePost` and `postPrepared` hooks on Local and Decentralized for use with the wrapper. Decentralized preparation returns the encoding result; publication allocates storage and cleans up failed attempts. Unwrapped implementations retain storage-confirmed writes. Media operations and deletion of published objects remain delegated to the underlying implementation.
