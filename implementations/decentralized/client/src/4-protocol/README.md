# Reading the decentralized protocol

Start with [the protocol entry point](index.ts). A post has two identifiers. Its URL contains the author and the content address of the encoded record. Its random storage key is how a reader can retrieve those bytes. Publishing writes the bytes to the author's bucket, then sends the key to the author's personal inbox before sharing it with anyone else. That way the author can find the key for deletion even if publication stops halfway through. The outbox waits for an acknowledgement from each intended inbox before confirming delivery. Retention is best effort.

The author's bucket holds the **record**, including the value and attestations. Every announcement of that upload carries the object URL and the same **storage reference**, consisting of the bucket key and the record's byte length. The announcement separately includes the channels and tickets disclosed to that reader.

To read the object, the client resolves the author's DID and fetches the record from the specified bucket using `storageReference.key` and `storageReference.size`. It checks the content address against the bytes and verifies the claimed channels and recipient tickets. URL lookup and channel discovery share this check. A deletion hint contains only the object URL. The client checks previously verified keys with `buckets.has`, starting with the most recently learned key and stopping as soon as one is present.

## Moving a record

To move a bucket, copy the records under their existing keys before updating the DID. Keep the old bucket available for at least 24 hours so readers with cached DID documents still find the same bytes. The URL stays the same because it depends only on the actor and those bytes. Sign out and back in once the new endpoint resolves, since a session keeps the endpoints it was authorized to use.

An author must never use the same storage key for different bytes, even after deletion or a move between buckets. An upload retry can use the same key for the same bytes.

To rotate a key, copy the bytes first, announce the new key under the same URL and keep the old one live during the handover. A reader who verifies the replacement keeps it even if a download started on the old key finishes later. Overlap alone cannot guarantee a safe switch. Readers can be offline, and a reader seeing two live keys for the first time has no ordering information to tell which one is newer.

Avoid rotating a key and deleting the same object at the same time. A deletion can miss a key announced after it checks the author's personal inbox. The protocol doesn't coordinate these operations across devices.

## The three designs we tried

| Organizing principle | What became easier to follow | Cost | What we kept |
| --- | --- | --- | --- |
| Graffiti operations | Read a complete post, lookup or deletion in execution order, including rollback. | A cold read traversed several methods before reaching the proof checks. | The order of operations and the separate login and media code. |
| Records and announcements | See exactly what the author, an allowed recipient and a shared inbox receive. The reader can distinguish invalid bytes, a missing key and an unavailable service. | The entry point mostly assembled components. Reading a publication required opening another file. | Audience-specific delivery, verified storage reads and lookup by URL. |
| Stages of a read | Follow untrusted bytes through decoding, verification, reuse and delivery. Consumers share verification and sponsorship while tracking their own incomplete reads. | Applying the same stages to every operation obscured the order of writes and rollback. | The encoding layer, separate histories for keys and announcements, and per-cursor retries. |

## Reading order

Follow the service, primitive and encoder calls in [index.ts](index.ts). The [storage record helpers](src/storage-records.ts) describe the data prepared for a post. The [verification helpers](src/announcements/verification.ts) pair tickets with attestations and reconstruct the reader's object. The protocol remembers where each object was verified and which announcement each reader can use to reconstruct it. Only the protocol decides when to go back to an inbox or bucket.

1. **Find services.** `inboxesFor` selects the session's inboxes or the defaults for guests. `bucketFor` and `personalInboxFor` resolve an actor's DID and read the corresponding endpoint. [Accounts](src/accounts/) manages sessions, handles and login.
2. **Post.** `prepareForStorage` creates the attestations, encodes the record, derives its URL and chooses a random storage key. The outbox calls `publishRecord` to write the bytes under that key. `announce` sends to the author first, then to every shared inbox for a public post or each allowed recipient for a private post.
3. **Read.** Get, delete and discovery use `resolveAnnouncement` to read the record from the author's bucket. It passes the bytes to `verifyAnnouncement`, which checks them against the URL and checks the message's channel claims and tickets against the record. If verification succeeds, `resolveAnnouncement` remembers where we found the object. To reconstruct a tombstone, we can pass previously downloaded bytes to `verifyAnnouncement` without remembering the key again.
4. **Get.** `getRecord` looks for a pending change in the outbox first, then uses `lookupRecord` to search the reader’s inboxes by URL. Authors look in their personal inbox. If no announcement verifies with cached results allowed, try the inboxes again with a refresh. An explicit refresh goes straight to that step. The protocol checks the size of the reader's view, requests pins for personal copies and then checks the schema.
5. **Delete.** The outbox cancels an unsent post or schedules a deletion. `deleteRecord` refreshes the author's personal inbox to find any new storage keys. It can find the keys on a new device without any local history. It verifies each announcement and can reuse cached bytes for keys it already verified. It ignores deletion hints because it will delete every verified copy anyway. It calls the same `announce` with the original object as the index and just its URL in the hint payload.
6. **Discover.** `discoverObjects` combines pending changes with matches from `discoverFromInboxes`. A single cursor tracks progress in the outbox and in each inbox. `announcementsForChannels` merges new messages with retries from earlier polls. `readPost` verifies each post and checks whether it matches. For a deletion hint or missing key, `tombstoneFor` checks whether we need to return a tombstone with the original object as seen by the reader.

[Media](src/media.ts) uses the same record operations for the descriptor and the bucket service for the raw file.

## Following an announcement

[`announce`](index.ts) chooses each inbox’s index and payload. [DeliveryProgress](src/outbox/delivery-progress.ts) remembers which destinations need another attempt. The author keeps all tickets and channel names. Each other recipient gets one ticket. The protocol encodes the payload, sends it with the index and requests pins for the author's successful copies. The inbox service records these requests locally. Publication can finish before the provider applies them.

On the way back, [AnnouncementQuery](src/announcements/query.ts) describes what the reader is looking for. Get and delete check the URL in the payload against the requested URL. Discovery asks each inbox for matching channels and verifies membership against the stored attestation. Get and discovery mask the verified object for the reader before checking the schema.

[mapConcurrent](../0-shared/map-concurrent.ts) handles up to 128 messages at a time across the inboxes in one discovery. A [KeyedQueue](../0-shared/keyed-queue.ts) processes messages for the same URL in the order the client receives them. Other URLs can make progress while one waits on storage.

[DiscoveryCursor](src/announcements/discovery/cursor.ts) saves each inbox’s position together with any failed reads once the stream finishes. Later polls retry those reads when due, alongside new arrivals. If we couldn’t save the verification history for a new message, we keep that inbox’s previous position so we can read it again even if the message is unavailable by ID. If a retry fails, we can still advance past newer messages. Discovery requests retention as each eligible personal message reaches the local schema check. Closing a stream early leaves those requests in the inbox service.

| Question | Entry point | Responsibility |
| --- | --- | --- |
| Which messages match? | [Inboxes](../1-services/index.ts) | Return matching messages and a cursor. Retrieve an individual message by ID when available. |
| Where did we verify this object? | [ObjectStorageKeys](src/announcements/object-storage-keys.ts) | Remember the verified storage keys for a URL across readers. |
| Which message can reconstruct a reader's object? | [ObjectMessages](src/announcements/object-messages.ts) | Remember the first verified inbox and message ID for each reader and URL. |
| Where do we get the object? | [`resolveAnnouncement`](index.ts) | Read the announced key from the author's bucket and remember where we found the object once the bytes verify. |
| Does the record support this announcement? | [`verifyAnnouncement`](index.ts) | Check the size, content address, kind, channel claims and recipient proofs and return the object for this reader. |
| What if the read fails? | [`resolveAnnouncement`](index.ts) | A 404 on a previously verified key tells us that key is missing. A bad proof disqualifies one message. A temporary outage leaves discovery a retry. |
| Which messages should we retain? | [Publication, reading and deletion](index.ts) | Pin the author’s copies and eligible personal messages before local schema filtering. Release known copies after confirmed deletion. |
| What happens if a bucket is offline? | [Discovery cursor](src/announcements/discovery/cursor.ts) | Remember failed reads per inbox. Let other results through and retry when due. |
| Which objects answer this channel query? | [`discoverFromInboxes`](index.ts) | Filter the visible objects. [Discovery helpers](src/announcements/discovery/) merge messages across inboxes and keep a position for each source. |

Anyone can announce a nonexistent key or send a deletion hint. Neither proves that a post is gone. We forget a previously verified key when the bucket returns a 404 for it. During rotation, a missing key rules out only that location.

If a URL lookup just read the object from the bucket, we know it still exists. We can ignore the hint and forget any missing keys. Cached bytes alone cannot settle a deletion. In that case, a hint or a 404 on any verified key prompts us to check the remaining keys until we find a live copy or confirm they're all gone.

If a deletion hint arrives while discovery is verifying a post, it waits for that verification so it can check the key we just learned. If the hint comes first, a later announcement must prove the object still exists before restoring it. During key rotation a reader can see a tombstone followed by the same object under its new key, even within one poll. Rotating a key doesn't require sending a deletion hint.

## Local writes and recovery

Every object write goes through the [outbox](src/outbox/index.ts). When Cache Storage and Web Locks are available, `post` and `delete` resolve after saving the change locally. [Pending changes](src/outbox/view.ts) are visible to get and discovery. Without persistent storage, the outbox waits for remote delivery before resolving. Deleting an existing object may require a read to find it first.

Delivery starts in the background by default. Set `gracePeriod` in milliseconds to delay new posts. A running tab pauses background delivery and its grace period while hidden. A new tab uses the original saved deadline, including time the app was closed. Deleting a post before delivery starts cancels it locally. Otherwise, the outbox schedules the deletion immediately, regardless of the grace period. Background failures can retry while the client is open, and restoring a session resumes saved work. Clearing browser storage can lose unsent changes.

The outbox saves the object and whatever data the protocol needs to deliver it. It marks a post as started before the first attempt. If the page closes during an upload, deleting the post later can still remove the uploaded bytes even if no inbox received the announcement.

The protocol chooses one key per post. After uploading, it asks the outbox to save only the data needed to announce the post, then sends the announcements. If saving that progress fails, the protocol tries to remove the unreachable upload. Once progress is saved, a retry checks that the key still exists. It never uploads the bytes again, since another device may have deleted them. If the author cancels an upload before it reaches their inbox, the outbox still has the key it chose. The client can delete it without checking whether the upload arrived because bucket deletion is idempotent.

The outbox remembers failed sends by recipient actor or shared inbox endpoint. A recipient's DID lookup can fail before we know the inbox address, so we retry the lookup too. Once the bucket confirms deletion, retrying a hint skips storage entirely. The original object remains the index so a query that matched the post can also find its deletion.

A failed bucket write is retried every five seconds. After a failed inbox send, retries start after five seconds and double the delay up to one hour. The outbox gives up on outstanding announcements 24 hours after the first failed send for that write. A lost acknowledgement can result in a duplicate message.

`flush(url, session)` skips the wait and tries the outstanding work once. Every intended inbox must accept the post or deletion hint. If a delivery fails, `flush` throws and the outbox discards the remaining work. A later `flush` with nothing pending returns immediately. A failed flush leaves successful writes in place. For example, the bucket may already have deleted the object even though a recipient missed the hint. A discovery cursor that relied on an unconfirmed change may expire.

A reader can see a pending post locally and miss its entire lifetime on the server. For example, the post could be delivered and then deleted on another device between polls. Once the post has left the outbox, the next successful fresh poll needs to find the announcement or a tombstone. Otherwise that reader must restart discovery. A cursor that never showed the pending post doesn't depend on it.

The [inbox service](../1-services/index.ts) owns retention. After a reload, the next authenticated inbox read with the same grant resumes outstanding requests. A pin failure cannot fail a read or roll back a post. A service may repeat a safe request while the caller is waiting. Only the outbox schedules a later publication attempt.

Media bypasses the outbox. If publication fails, the protocol attempts to remove the uploaded media and descriptor.

## Retrying reads

A DID lookup failure or an unavailable bucket leaves the object's status unknown. The discovery cursor remembers failed reads by message ID within each inbox and failed deletion checks by URL across all inboxes. Both use the same [retry queue](src/announcements/discovery/retry-queue.ts). Each poll takes up to 32 eligible items from each queue. Failed attempts return to the back of the queue with a delay that doubles from one second up to one minute.

The stream reports each failed attempt once. While a retry is waiting, new arrivals still come through. A repeated hint or a 404 for the same URL leaves the retry deadline unchanged.

## Where performance optimizations belong

Call the [services](../1-services/index.ts) when the protocol needs them. Start independent work concurrently, with a bound on outstanding work. This gives each service the opportunity to share requests, batch them or use a cache. The protocol must still work with an adapter that handles each call separately.

If an optimization only needs the arguments and results of one service, implement it behind that service's API. For example, two announcements can lead to the same bucket read. The bucket can fetch the bytes once. The protocol still verifies the claims in each announcement independently.

Keep decisions that depend on the reader, the query or evidence from several services in the protocol. For example, the DID resolver shares simultaneous lookups and can reuse a failure for one second. The protocol keeps track of which objects still need verification. It can ask for the same DID again whenever another announcement needs it. Similarly, the protocol decides which verified messages deserve a pin, and the inbox decides how to combine pin requests.

The [inbox service](../1-services/src/inboxes/index.ts) owns query history. A refresh checks for new arrivals. With `refresh: false` the service can replay a completed query without contacting the provider. History stores immutable messages by inbox, access grant and ID. A pin belongs to one reader and can change. A replay can therefore omit `pinnedByMe`. A fresh result can also predate a queued change. A repeated pin is safe.

[ObjectStorageKeys](src/announcements/object-storage-keys.ts) remembers where we verified each URL in the author's bucket. `lookup` returns the known keys. After verifying a key, pass the lookup result and the key to `remember` so it can detect a concurrent deletion. `forget` removes one key at a time, as soon as we learn it's gone. A missing list tells us nothing about deletion. An empty list means we removed the last verified key.

[ObjectMessages](src/announcements/object-messages.ts) remembers the first verified message ID and inbox for each reader of an object. Anyone can resend a genuine announcement, so a duplicate cannot replace the original. The inbox holds the message itself. Get uses the inbox's URL query. Discovery uses `reconstructDeletedObject` to retrieve the original message by ID and verify it against the original bytes for a tombstone. If the message or original bytes are missing, the cursor expires and the app can rebuild its results.

All readers of a URL share one entry. An entry for other readers lets us ignore a hint for a post this reader never saw. If the entry itself is missing but verified storage keys remain, check the bucket before expiring a cursor. If both histories disappear, the protocol has no evidence that it ever saw this URL.

A 404 rules out only a previously verified location. Once the last verified location is gone, more than one cursor or announcement can report the same deletion. If an inbox repeats an announcement for a forgotten key, we check the bucket again. Cached bytes can still help reconstruct a tombstone, but cannot establish that the object still exists.

An author can delete from a different device. The personal inbox supplies the storage keys. After deletion, the client withdraws the author's pins on all announcements of the post in the background, including those for old storage keys. It can reuse the personal inbox query it just made. For public posts it also queries each shared inbox by URL. Other accounts keep their pins. Private posts never trigger shared lookups. Closing the app or losing connectivity during cleanup can leave pins behind.

Both `get` and `discover` request a pin for a verified personal message if the reader has access, the URL or an attested channel matches, and the visible object fits the size limit. Requesting the pin before the local schema check keeps the pin from revealing whether the object matched. On learning of a deletion, a reader can release the saved original if it was in their personal inbox. Pins on duplicates may survive. Reading a deletion hint never triggers a search for shared pins. The [inbox service](../1-services/src/inboxes/pins.ts) records each requested pin or unpin locally and applies it in the background. Later requests supersede earlier ones for the same grant and message. Temporary failures are retried with backoff. Retention failures cannot roll back a publication, invalidate a verified read, or undo a deletion.

If another read succeeds while this one fails, the cache keeps the successful verification. Discovery reports the failure and can use that verification on the next poll. URL lookups and deletions have no retry cursor.

Concurrent discoveries share verification history while advancing independently. If a key is removed during verification, a late read cannot restore it. If the reader was verifying a new key, we ask the bucket whether that key is still there. It could be a replacement for the key that disappeared. Each discovery has its own queue, so another tab or search can verify a replacement while the old key disappears.

The protocol passes the inbox cursor back unchanged. It uses `getMessage` to retry an interrupted read or reconstruct a tombstone. A missing pending message can be skipped because it never supplied a result to that cursor. For a deletion, a temporary inbox failure leaves the URL for a later attempt. If the original message or bytes are gone, the cursor expires so the app can rebuild its results.

The protocol can issue independent reads of the same key. Sharing those requests is optional. A bucket must honor each read's byte limit and freshness policy. The client requests fresh bytes when refreshing an object and the first time it verifies a key. Deletion can reuse a verified key's cached bytes because the author never stores different bytes under that key. If the key is already gone, deleting it again succeeds. Presence checks leave cached bytes available for a tombstone.

Test HTTP request counts and wire formats with the service implementation. Protocol tests can check when a service call is necessary, which objects a reader sees and how a query recovers from failure.

## Where the boundaries are

- **Read limits.** A bucket record can add up to 32 KiB of metadata to the encoded value. A query skips announcements larger than `maxSize` plus this allowance before fetching the record. The final size check still measures the object after masking, including on cache hits.
- **Encodings.** Bucket records and inbox announcements each start with a format byte. The first format is `0x01` followed by DAG-CBOR. The caller chooses a format on write. The decoder reads it from the bytes. A media descriptor uses the bucket record format. The media file itself stays opaque. The [storage record](../3-encodings/src/storage-record/index.ts) and [inbox payload](../3-encodings/src/inbox-payload/index.ts) share framing. [Object URLs](../3-encodings/src/object-url/index.ts) use one spelling for each component. Literal `!` and `~` are escaped so they remain distinct from `:` and `/`. The current writer produces a fixed-width multihash in URL-safe, unpadded base64url. For a draft, `sizeOf` uses an example address and the real actor, so URL escaping and CBOR length headers are measured normally. A variable-width writer would need a different bound. [Encodings](../3-encodings/index.ts)
- **Large records.** The bucket service decides which bytes to keep. Verification checks the bytes against the URL even on a cache hit. A deletion hint can be checked with `buckets.has` regardless of record size. After deletion, discovery can try to recover the original from the bucket cache. If it cannot retract a result from this scan or a previous one, the cursor expires. A fresh scan invalidates deleted records and releases pins, but only returns a tombstone for an object it already yielded in that scan.
- **Local state.** Lookup and discovery share verified locations across readers and remember message IDs separately for each reader. Each discovery cursor tracks its own outstanding reads. The service stores message IDs in blocks so an idle poll reads no cached IDs. Pending pin changes are scoped to the inbox and a fingerprint of the access token. After a reload, another authenticated read or pin change with the same grant resumes the work. A different token starts a separate queue. If persistent storage is unavailable, closing the tab can lose pending changes. A change to the cache format starts a fresh cache and expires its cursors. [ObjectStorageKeys](src/announcements/object-storage-keys.ts) · [ObjectMessages](src/announcements/object-messages.ts) · [Inbox history](../1-services/src/inboxes/history/index.ts) · [Discovery cursor](src/announcements/discovery/cursor.ts)
- **Services.** Remote requests go through account providers, authorization issuers, DID resolution, buckets and inboxes. The protocol owns the DID service names, handle resolution and the choice of inboxes. Login saves the service's request ID before following its redirect. On return, Sessions asks the service that issued each pending ID to read its callback. Only the matching request resumes. If an issuer declines or the user cancels, the client tries to revoke grants already received for that attempt. [Service construction](index.ts) · [DID service selection](src/accounts/endpoints.ts) · [Sessions](src/accounts/sessions/index.ts)
- **Primitive methods.** The protocol [chooses methods](src/methods.ts) for new records. Each HMAC attestation and personal channel identifier starts with the [HMAC code and hash code](../2-primitives/src/hmac.ts). The stored allowed attestation identifies the method, so the recipient's ticket contains only the key. Personal inbox lookups require senders and readers to choose the same method before querying.
- **Channel filtering.** The protocol uses [stable identifiers](../2-primitives/src/personal-channel-masks/hmac/index.ts) for personal channels. Send and discovery derive the same identifier from the recipient's actor ID and channel name. Export preserves those identifiers for a new provider. The author's payload retains the original names. Shared channel lookup and the randomized channel attestation in storage are independent.
- **Schema matching.** [Discovery](src/announcements/discovery/cursor.ts) keeps the full schema in the cursor. The [inbox filter](../0-shared/schema.ts) keeps safe constraints on `value`, `actor` and `url`. For example, a query for notes visible in exactly one channel can ask the inbox for notes. Only the reader can check the visible channel count. An adapter can widen the filter further. Authors need a verified personal copy that discloses every attested channel and the full allowed list. Verification rejects partial author copies before caching. Authors skip their shared copies during discovery. A different recipient can read a private post with just their own ticket. Other readers match their query against the stored channel attestation, even when an inbox supplied all the names. The client applies the original schema to the reader’s view before returning an object or a tombstone. A verified personal message can therefore be pinned even when the app never sees it.

- **Adapter assumptions.** The bucket conformance suite covers presence, missing keys and enforcement of the read bound. Only the loss of all verified locations can establish deletion. The client must verify any key supplied by an inbox against the object's content address before relying on it. Inbox history also needs stable message IDs and immutable payloads. Each pin or unpin addresses one message. A missing or expired message ends the background attempt. [Cloudflare](../1-services/src/inboxes/custom-cloudflare/pin-batches.ts) combines concurrent requests for the same inbox, token and operation. If the worker rejects a batch because a message is missing, the adapter splits it to isolate the missing IDs. [Bucket tests](../1-services/tests/storage-buckets.ts) · [Inbox contract tests](../1-services/tests/inbox-query.ts)

## Findings for a later change

| Area | Existing behavior and decision |
| --- | --- |
| Media | The content address authenticates the descriptor. The separate file has an upper size bound and no content digest or exact-length check. An ambiguous failure uploading the raw file can also leave it in storage. |
| Accounts and service selection | Login currently requires a bucket, a personal inbox and at least one shared inbox. A private-only account could potentially use fewer services. The manual handle shortcut also assumes the provider host is the handle suffix. Both are policy choices for future providers. |
