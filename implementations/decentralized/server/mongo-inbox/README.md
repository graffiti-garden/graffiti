# Encrypted shared inbox service

The Graffiti Worker forwards `POST /i/shared/qe/v1/{keys,send,query,pin,unpin}` to this service. The browser wraps MongoDB field keys and produces Queryable Encryption insert and query payloads. The service uses the official MongoDB Node driver to execute those payloads against an encrypted collection. The Worker verifies Graffiti sessions for pin operations and forwards only the account ID.

## Deployment

1. Provide a dedicated MongoDB 8.0+ replica set or sharded cluster with access control. Set `MONGODB_URI` for the service and optionally `MONGODB_DB` (default `graffiti_shared_inbox`). Its database user needs CRUD, collection creation and index creation on that database.
2. Configure the same random secret of at least 32 characters in the Node service environment and Worker secret `SHARED_INBOX_QE_TOKEN`. Set the Worker variable `SHARED_INBOX_QE_URL` to the base URL of the private service. Use HTTPS between hosts. Plain HTTP is supported at loopback for local development.
3. Run `npm run start:mongo-inbox -w @graffiti-garden/server`. The service listens on `127.0.0.1:8788` by default. Set `HOST` and `PORT` for your reverse proxy. Apply deployment-level request and storage quotas to anonymous submissions and channel provisioning.

Run the integration tests against a local test replica set from the repository root. They create and drop their own randomly named databases. The browser test uses Playwright Chromium or the executable selected with `CHROME_PATH`.

```sh
TEST_MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0' npm run test:mongo-inbox -w @graffiti-garden/server
```

## Storage and retention

Each searchable channel uses independent field keys and one MongoDB encrypted collection with its two metadata collections. An index row contains an encrypted string fact and an optional encrypted double. Numeric comparisons are scoped to the fact for their path. Boolean expressions combine matching message IDs across rows. URL-only announcements use shared ordinary collections for their ciphertext and sequence and do not provision field keys.

A transaction publishes the envelope, sequence and index together. An account can sponsor retention with a pin. Unpinned entries expire after 30 days. Queries exclude expired entries immediately and the service collects their envelopes and index rows in the background. MongoDB's separate encrypted search metadata grows with writes. Its compaction requires a key-holding client. This service has no channel keys or compaction tokens. [MongoDB encrypted collection maintenance](https://www.mongodb.com/docs/manual/core/queryable-encryption/fundamentals/manage-collections/)

The service sees opaque channel and message identifiers, counts, ciphertext sizes, sequences, pinning account IDs, query shapes, search/access patterns and timing. Channel secrecy depends on channel entropy. A guessed channel can be tested by deriving its namespace. MongoDB's security analysis excludes persistent access to both the index and query transcripts, especially for range searches. [MongoDB Queryable Encryption security guarantees](https://www.mongodb.com/docs/manual/core/queryable-encryption/reference/limitations/#security-guarantees)
