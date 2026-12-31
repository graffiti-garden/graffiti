# @graffiti-garden/helper-streams

## 0.2.0

### Minor Changes

- d2da722: Use version 2 of the Graffiti API. The helper functions are unchanged.

### Patch Changes

- Updated dependencies [4b4cdb5]
- Updated dependencies [79fd514]
  - @graffiti-garden/api@2.0.0

## 0.1.0

### Minor Changes

- 2d31bf6: Add `postStream()` and `discoverStreams()` for live audio and video over the Graffiti object API. Discovery yields a native media stream for each matching publication and a tombstone when it ends. Breaking the loop or calling `.return()` closes all its players.
  
  Use MoQ for capture, codecs and playback. Publish short-lived frame objects with periodic setup data for late viewers. Include browser tests and a device demo using Realtime over Decentralized.

### Patch Changes

- Updated dependencies [1e9de93]
- Updated dependencies [0bf737b]
  - @graffiti-garden/api@1.11.0
