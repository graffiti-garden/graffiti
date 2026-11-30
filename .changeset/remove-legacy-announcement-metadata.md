---
"@graffiti-garden/implementation-decentralized": patch
---

Remove obsolete announcement-location metadata and message-ID deletion hints after
the server data migration. Reset cached announcements, query histories,
verification state, and discovery cursors so reads use the migrated entries.
