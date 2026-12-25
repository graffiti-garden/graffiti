---
"@graffiti-garden/streaming": minor
---

Add `postStream` and schema-filtered, continuous `discoverStreams` over the Graffiti object API. Both `postStream()` and `source.receive()` immediately return handles with `done` and `stop()`. Await `receiver.stream` for the native MediaStream. Close discovery with `break` or `discovery.return()`, even during a pending read.

Carry encoded frames as Blob byte strings and schedule deletion of frames and announcements after 250 ms. Confirm live sources with a renewal and expire them after three seconds of local inactivity. Ending a selected track closes the publication. Pending write failures still surface during shutdown.

Include Node entry point checks, browser tests and a device demo using Realtime over Decentralized with an explicit one-second upload grace period.
