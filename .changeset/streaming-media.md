---
"@graffiti-garden/streaming": minor
---

Add `postStream` and schema-filtered, continuous `discoverStreams` over the Graffiti object API. Both `postStream()` and `source.receive()` immediately return handles with `done` and `stop()`. Await `receiver.stream` for the native MediaStream. Close discovery with `break` or `discovery.return()`, even during a pending read.

Carry encoded frames as Blob byte strings. Delete frames and renewing announcements after 250 ms, without flushing, so the default one-second outbox can cancel their uploads. Expire sources after three seconds without an announcement; distinguish multiple streams from one actor with stable logical IDs.

Include Local browser tests and a device demo using Decentralized, Outbox and Realtime, with native media controls and persistence diagnostics.
