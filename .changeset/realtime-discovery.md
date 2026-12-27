---
"@graffiti-garden/wrapper-realtime": patch
"@graffiti-garden/api": patch
---

Keep live discovery responsive while peers fetch missing updates. Prevent delayed posts from undoing recent deletions and preserve private results when public history fills up.

Increasing `maxSize` now throws `GraffitiErrorCursorExpired` if the cursor or any queried channel is already live. Start a new `discover` with the larger limit. The API conformance tests accept cursor expiry on an increase and still reject replayed results.
