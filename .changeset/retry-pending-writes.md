---
"@graffiti-garden/api": minor
---

If `flush(url, session)` fails, automatic retries stop. Call `flush` again with the same URL to retry the remaining work. Some recipients may already have seen the change, so posting again could create a duplicate.

To cancel a pending post, call `delete`. It cleans up any partially completed work where possible.
