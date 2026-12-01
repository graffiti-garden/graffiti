---
"@graffiti-garden/implementation-decentralized": patch
---

Recheck verified object storage on explicit get/getMedia refreshes. Detect deletion even if its inbox announcement was lost, and report transient read failures without discarding the cached object.
