---
"@graffiti-garden/helper-streams": minor
---

Add `postStream()` and `discoverStreams()` for live audio and video over the Graffiti object API. Discovery yields a native media stream for each matching publication and a tombstone when it ends. Breaking the loop or calling `.return()` closes all its players.

Use MoQ for capture, codecs and playback. Publish short-lived frame objects with periodic setup data for late viewers. Include browser tests and a device demo using Realtime over Decentralized.
