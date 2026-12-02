---
"@graffiti-garden/implementation-decentralized": patch
---

Make unpinning best effort: clean up known announcements without extra inbox scans, cleanup retries, or compensation for pins completing after deletion. Attempt cleanup on a fresh pinned announcement's storage 404. Keep validation and retries that retain valid objects unchanged.
