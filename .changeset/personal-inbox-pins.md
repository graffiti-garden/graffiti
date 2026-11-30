---
"@graffiti-garden/implementation-decentralized": patch
---

Automatically pin validated personal-inbox messages in batches. Fresh pin-status hints avoid redundant requests without being cached. Failed pins are reported without hiding verified objects and retried on later discoveries using the existing capped backoff. Shared-inbox readers do not sponsor other authors' messages. Older discovery cursors expire; the public Graffiti API is unchanged.

After a pin request fails, defer remaining pin batches to later polls. Pin failures during `get()` are logged without failing a successful read; they can be attempted again when the object is rediscovered.
