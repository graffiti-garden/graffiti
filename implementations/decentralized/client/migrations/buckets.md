# Encrypted storage buckets

The Graffiti storage service API still accepts the original item key for put, get and delete. Authenticated export still yields those same keys. A reader needs only the bucket endpoint and item key. Graffiti generates its item keys from 32 random bytes. A guessable application-supplied key allows offline guesses against its storage locator.

The client uses HKDF-SHA-256 with the item key and bucket endpoint to derive a locator and an independent AES-256-GCM key. A wire value contains the version byte 1, a random 96-bit nonce, and ciphertext with a 128-bit tag. The locator is authenticated as associated data. The service sees encrypted bytes, their lengths, the locator and access patterns. Separate `/v1` service routes prevent old servers from accepting encrypted writes without storing their export information.

Each write also sends a compact JWE containing the original item key, with ECDH-ES and A256GCM. The owner public key comes from the local authorization, and the protected JWE header binds the item to its locator. Export decrypts each JWE and re-derives the locator for the bucket before returning the key. The storage provider can omit, replay or delete data. Under the existing protocol an inbox that receives a plaintext announcement also receives its item key. End-to-end confidentiality against that inbox requires encrypted announcement delivery.

## Account recovery

On first login in a browser, enter the account recovery code or explicitly create one and save it in a password manager. The code is a P-256 private key. The guard stores it in its own origin’s Cache API when available. If the browser blocks that cache, an entered code stays in memory for the lifetime of that guard page. After a reload, enter the saved code again to export. Retaining this code is necessary for a complete export after browser data is lost. The opaque, serializable session carries only the OAuth bearer and the matching public point. The server receives the ordinary bearer. A restored guard iframe can immediately write new items even when its cache is empty. Export in a new partition asks for the saved code and checks it against the restored session. An old plaintext OAuth session must sign in again.

The first-party issuer supplies a stable account ID across bearer and scope changes. With another issuer, a changed scope set can require re-entering the same code. Use that code for each bucket belonging to the account. A bucket pins an endpoint-specific fingerprint on its first write and rejects a different recovery credential. If you selected the wrong code, sign in again and enter the original on the recovery prompt. To change a compromised recovery credential, restore the old one, export its items, and re-upload them to a fresh bucket under the new credential. Previously shared item keys and previously copied data remain usable. Headless login reads the saved code from `GRAFFITI_RECOVERY_CODE`.

## One-time cutover

Freeze writes to the legacy bucket and keep its original server available for the export. Prepare an empty bucket running the new server at its permanent HTTPS endpoint. Use separate source and destination endpoints during the copy. Graffiti resolves the actor’s current bucket through its DID document, so existing object URLs and item keys can survive this move.

Use a trusted owner machine. From the repository root, run `npm ci` and `npm run build -w @graffiti-garden/api`. Save each ordinary OAuth bearer and the owner’s recovery code in a separate owner-readable file. For a first deployment with no recovery code yet, the following command creates a new file with owner-only permissions and refuses to overwrite an existing one. Save the same code in a password manager and enter it when signing in.

```sh
npm run -w @graffiti-garden/implementation-decentralized migrate:bucket -- \
  --new-code-file /absolute/path/to/account-recovery.code
```

Run the copy with write access only to the new bucket. Keep that destination exclusive to this copy until cutover.

```sh
npm run -w @graffiti-garden/implementation-decentralized migrate:bucket -- \
  --source https://old.example/s/BUCKET \
  --destination https://new.example/s/BUCKET \
  --source-token-file /absolute/path/to/old-bearer \
  --destination-token-file /absolute/path/to/new-bearer \
  --recovery-code-file /absolute/path/to/account-recovery.code
```

The script checks each decrypted destination value against the source and verifies the complete owner export against the original key set. It can resume a partial copy. It refuses to overwrite an existing item with different bytes. After all items verify, point the actor’s DID bucket service to the destination, switch clients to the new release, then retire the old bucket according to the provider’s deletion and backup policy. Keep the source until the cutover succeeds. A provider that already saw the old keys or plaintext can retain them.
