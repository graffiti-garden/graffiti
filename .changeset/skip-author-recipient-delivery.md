---
"@graffiti-garden/implementation-decentralized": patch
---

Skip the redundant recipient announcement when an object's author is included in its allowed list. The author still receives the complete announcement with all access tickets, avoiding an extra copy that fails validation.
