# Browser encryption for shared inboxes

A client writes one AES-256-GCM envelope per shared lookup. HKDF-SHA-256 derives separate routing, encryption, message-ID and MongoDB wrapping keys from the channel or object URL. Its context includes the inbox endpoint, protocol version and lookup kind. This keeps a direct object lookup separate from discovering replies posted on the object's URL. The envelope authenticates its scope and message ID. Graffiti still verifies the author's assertion and storage record before returning an object.

## Encrypted JSON Schema filters

For each channel, the inbox service indexes the named JSON properties of its queryable message object. It treats the separate metadata bytes as opaque. A fact includes its entire path as an array of literal property names. The browser encrypts path existence, JSON type and scalar equality facts with MongoDB's Indexed algorithm. It encrypts numeric values with the Range algorithm using BSON doubles. Numeric comparisons preserve fractional values, strict bounds and inclusive timestamp cutoffs. Encryption hides the literal path and comparison value from the wire.

For example, an app can supply its usual schema to `discover` to find summaries timestamped at or after a checkpoint.

```json
{
  "properties": {
    "value": {
      "required": ["kind", "timestamp"],
      "properties": {
        "kind": { "const": "summary" },
        "timestamp": { "type": "number", "minimum": 1700000000000 }
      }
    }
  }
}
```

The inbox combines encrypted predicates and returns matching candidates. The browser applies the full schema to each verified object as visible to the caller. Optional properties follow JSON Schema semantics. Array contents and unsupported keywords are evaluated locally. Graffiti applies predicates over the reader’s visible channels after verifying its own record. Large filters can select a wider candidate set. An object exceeding the indexing budget gets an encrypted catch-all fact so it remains discoverable. A direct URL read retrieves the encrypted envelope without loading the search library.

## Existing announcements

Freeze writes and take a D1 snapshot before switching clients and the Worker. On a trusted machine, materialize that snapshot as SQLite. Set `MONGODB_URI` and `MONGODB_DB` to a dedicated, offline destination and run the following at the repository root (Node 24+).

```sh
npm run migrate:shared-inbox -w @graffiti-garden/server -- snapshot.sqlite https://graffiti.actor/i/shared
```

The converter validates every old shared entry's routing labels before copying. It learns channel names from personal copies in the snapshot. If a remote author used an unknown channel, supply a JSON array of names as the final argument. An old public verification ID alone cannot recover its channel or derive its encryption key. Each retained entry, including deletion hints, receives one copy per route with its original pin sponsors and expiry. The converter reports counts and can be rerun against the same frozen source and destination. Keep the endpoint argument exactly as clients will use it because it is part of key derivation.

After checking the destination and switching clients, retire the old shared rows and their backups according to your retention policy. Old clients cannot post or query the hosted shared HTTP endpoints. Previously disclosed labels, values, or storage keys remain known to anyone who copied them. Browser discovery histories can be rebuilt from a fresh query after cutover.

## What the provider can learn

The provider observes scope identifiers, which fact rows belong to each message, which rows carry numbers, query structure, result membership, traffic and message sizes. A range token applies to the channel's numeric index. Someone who knows the channel can produce chosen thresholds, or simply decrypt its shared messages. A guessable actor URI therefore gives no secrecy against someone who can guess it. The provider can also omit results. MongoDB's analysis excludes persistent access to both the database and query transcripts. This matters for an inbox operated by an untrusted party. [MongoDB security guarantees](https://www.mongodb.com/docs/manual/core/queryable-encryption/reference/limitations/#security-guarantees)

## Building and running

The browser loads a separate search chunk on its first channel write or indexed query. It contains MongoDB's upstream explicit-encryption implementation, BSON, and the synchronous AES and hash hooks supplied by the noble packages. The production chunk is approximately 126 KiB gzipped. Graffiti uses MongoDB's local key-wrapping API inside the browser so the channel holder retains custody. MongoDB recommends a remote KMS for its supported production deployments. Graffiti's browser adapter and channel-key design have not undergone an independent audit. [MongoDB deployment guidance](https://www.mongodb.com/docs/manual/core/queryable-encryption/features/)

The browser artifact ships in `client/vendor`. To rebuild it, activate Emscripten 4.0.23 and run `bash wasm/build.sh` from this directory. The script checks out exact upstream commits and builds only the static libraries needed for equality and range. Source and bundled notices are available with the artifact. [libmongocrypt 1.21.2](https://github.com/mongodb/libmongocrypt/tree/99eafb4d2717d989b8215193f1772492bbc7684a), [libbson 2.5.6](https://github.com/mongodb/mongo-c-driver/tree/61049c015af6f23630e3cb2ff9419fd12be842a1)

The Worker delegates encrypted queries to a MongoDB 8.0+ service. Each searchable channel requires one data collection and two metadata collections. URL lookups share ordinary storage. See the service guide for deployment, tests, quotas, retention and encrypted metadata growth. [Service guide](../server/mongo-inbox/README.md)
