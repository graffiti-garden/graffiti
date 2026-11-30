---
"@graffiti-garden/realtime": minor
"@graffiti-garden/implementation-local": patch
---

Replace the experimental RealtimeRoom extra with the GraffitiRealtime wrapper, published under the same package name. Ordinary Graffiti object methods use authenticated Trystero peers for frequent live activity while the supplied implementation owns persistence and flush. One-off and anonymous reads continue through storage. Media operations delegate unchanged to the underlying implementation.

Keep live history, cursors, and idle rooms short-lived and bounded. Wake continuous discovery on changes and pace empty polls for Vue autopoll. Use Graffiti signaling with explicit flushes, retry actor verification, and acknowledge readiness before sending live objects. Include a minimal Vue cursor demo and tests over Local and real Trystero connections.

Keep concurrent Local publications after a discovery snapshot's cutoff in its continuation, so fast polling does not deliver them twice.
