---
"@graffiti-garden/streaming": minor
---

Add `postStream` and schema-filtered, continuous `discoverStreams` over the Graffiti object API. Sources expose `receive()` with a native MediaStream, `done`, and `stop`; MoQ handles capture, codecs and synchronization.

Carry encoded frames as Blob byte strings. Delete frames and renewing announcements after 250 ms, without flushing, so the default one-second outbox can cancel their uploads. Expire sources after three seconds without an announcement; distinguish multiple streams from one actor with stable logical IDs.

Include Local browser tests and a device demo using Decentralized, Outbox and Realtime, with native media controls and persistence diagnostics.
