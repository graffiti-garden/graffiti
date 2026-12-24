---
"@graffiti-garden/implementation-decentralized": minor
---

The decentralized client now includes an outbox. Remove `@graffiti-garden/wrapper-outbox` and call `post` directly. The client no longer exposes `preparePost`, `postPrepared` or `GraffitiDecentralizedPreparedPost`.

Use `flush(url, session)` to confirm delivery or retry a failed flush. Set `gracePeriod` in milliseconds to give users time to cancel a post before publication. It defaults to zero.

Users can choose an account through their account provider or log in with a handle. If you set `identityCreatorEndpoint`, replace it with `defaultAccountProviderEndpoint` and supply the provider's base URL (for example, `https://graffiti.actor`).

The storage record and inbox message formats have changed. Existing deployments must migrate their data and internal object URLs before switching clients. Start a fresh discovery after upgrading.
