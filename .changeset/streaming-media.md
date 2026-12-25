---
"@graffiti-garden/helper-streams": minor
---

Add `postStream` and schema-filtered, continuous `discoverStreams` over the Graffiti object API. Both `postStream()` and `source.receive()` immediately return handles with `done` and `stop()`. Await `receiver.stream` for the native MediaStream. Close discovery with `break` or `discovery.return()`, even during a pending read.

Report a source on the first matching announcement. It expires after 1.5 seconds without a renewal, or three seconds after the last renewal. Carry encoded frames as Blob byte strings and schedule deletion of frames and announcements after 250 ms. Ending a selected track closes the publication. Pending write failures still surface during shutdown.

Include Node entry point checks, browser tests and a device demo using Realtime over Decentralized with an explicit one-second upload grace period.
