# Reissuing records with salted assertions

Run this once per author from a source checkout of this revision. Install the repository dependencies and build the API workspace first. The destination services come from the author's current DID. Keep the old personal inbox and bucket available at their original endpoints until the migration completes. Pause posts and deletions for that actor until the migration and cutover are complete.

The source is the author's complete personal-inbox export together with the original bucket bytes. The author copy provides the names and recipient tickets needed to check each old Ed25519 channel signature and each allowed-list entry. An ordinary recipient copy, masked public announcement or bucket dump alone cannot recover this information. The command needs the owner's existing OAuth bearer tokens for personal export and pinning, bucket writes and each shared inbox's pins. Historical channel signatures are checked with the public key derived from each channel name.

Put the original personal-inbox bearer in `sourceToken` and the destination services’ operation credentials in `tokens`. For an encrypted destination, use the complete client-side credential produced by its normal authorization or recovery flow. Put these values in a private JSON file. Give the file and journal access only to the operator. The old export receives only the original personal-inbox bearer. The installed personal-inbox client validates each destination endpoint before receiving any announcement.

```json
{
  "actor": "did:web:alice.example",
  "sourceToken": "original-personal-inbox-token",
  "tokens": {
    "https://provider.example/i/alice-inbox": "personal-inbox-token",
    "https://provider.example/s/alice-bucket": "storage-bucket-token",
    "https://provider.example/i/shared": "shared-inbox-token"
  }
}
```

If the actor has already rotated providers, include `sourceDidDocument` with a trusted, previously verified copy of that actor’s old DID document. Without it, the command uses the current DID for the source locations. Copy backing media under their original application-level keys before reissuing descriptors to a different bucket. Use the actor's actual supported DID and service URLs. Run the command from the repository root. Supply absolute paths because npm runs the command in the client workspace.

```sh
npm run build -w @graffiti-garden/api
npm run --silent migrate:assertions -w @graffiti-garden/implementation-decentralized -- \
  /absolute/private/config.json /absolute/private/assertion-journal > /absolute/private/url-map.jsonl
```

Each completed line contains `oldUrl` and `newUrl`. Re-encoding changes the stored bytes, so their content address and Graffiti URL change. Use the map to update application references and distributed links as appropriate. Arbitrary strings in application payloads are preserved. Media descriptors retain their bucket key and therefore share the underlying media with their original descriptor. Deleting the old media through the media API also removes that shared data.

A missing bucket key produces an `unavailable` line, including for previously deleted records. Invalid signatures, incomplete author copies or failed deliveries produce a `failed` line and a nonzero exit status. Records missing even from the source export require a separate complete author backup. Keep the private journal across retries. It persists the new bytes, URL, bucket key and tickets before the first write, and marks a record complete after publication and pinning. Re-running with the same journal emits the same URL map. Keep the original records and announcements through cutover so older clients can still read them.

## Stored format

The existing CBOR map retains its `v`, `c`, `n`, optional `a` and optional `r` fields. The `n` bytes are the Graffiti HMAC method byte `01`, the SHA2-256 multihash code and length `12 20`, and a fresh 32-byte salt. Each entry in `c` is HMAC-SHA-256 keyed by that salt over the DAG-CBOR array `["graffiti/channel-mask/v1", actor, channel]`. Each allowed actor receives their existing-format random secret ticket and checks its HMAC against any entry in `a`. Both commitment arrays are sorted by digest. Their lengths remain visible. The salt is public, so a reader with the stored record can test guessed channel names. A fresh salt prevents matching two stored objects by comparing channel commitments alone. Plain inbox routing labels can also be tested against guesses. A plain inbox provider can correlate shared projections by their object URL.

Graffiti authenticates the record through its content-addressed URL and its presence in the actor's DID-selected bucket. Inbox tags route candidates. Membership is verified against the stored commitments, including when a caller asks for a channel by name after the original has been deleted.
