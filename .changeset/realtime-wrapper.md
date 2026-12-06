---
"@graffiti-garden/realtime": minor
"@graffiti-garden/wrapper-outbox": patch
"@graffiti-garden/implementation-decentralized": patch
---

Replace the experimental RealtimeRoom extra with the GraffitiRealtime wrapper, published under the same package name. Frequent Graffiti object operations share live updates through Trystero, with Nostr signaling, anonymous public discovery, and Graffiti proofs for actor authentication. Use Trystero's default servers or configure relays and ICE servers. Persistence, flush, and media operations remain with the supplied implementation.

Keep live updates, cursors, and idle rooms short-lived and bounded. Pace empty polls for Vue autopoll and reduce storage polling during realtime activity. Clean up actor proofs on leave and after abandoned pages. Include a Vue cursor demo, API conformance tests, real Trystero connection tests, and Graffiti signaling as an unused example.

Pause the outbox's remaining grace period while the page is hidden, without delaying explicit flushes. Propagate expired or revoked sessions from decentralized discovery, and avoid repeating remote cleanup for cached tombstones.
