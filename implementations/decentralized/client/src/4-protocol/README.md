# Graffiti Protocol

The main protocol flow is formally documented in the [entry point](./index.ts). The protocol also supports migration between services and rotating storage keys. Both of these do not occur during everyday operation but the protocol makes certain assumptions about how these operations are performed, which are documented here.

## Migration

### Storage Buckets

To migrate, copy all of the key/value pairs byte-for-byte from one a bucket to another. Once complete, update the DID to point to the new bucket. Changing the DID before the storage has been transferred can result in objects being erroneously marked as deleted.

Keep the old bucket available for at least 24 hours so readers with cached DID documents don't accidentally mark objects as deleted. Sign out and back in once the new storage endpoint resolves, since a session keeps the endpoints it was authorized to use.

### Personal Inboxes

To migrate, iterate over each announcement in the inbox and use the Graffiti protocol to construct the announced object, replacing its channels with the masked channel identifiers from the export. Use this object as the index to send the original payload to the new inbox. Pin the new message as appropriate.

Update the actor's DID to point to the new inbox. Sign out and back in once the new inbox endpoint resolves, since a session keeps the endpoints it was authorized to use.

Keep the old inbox open for at least 24 hours to catch messages sent my senders with cached DID documents. After this holdover, copy any of these final messages over to the new inbox.

### Handles

To migrate, first update set up the DID for the new handle to point to the actor DID in its `alsoKnownAs` list. Then update the actor DID to include the handle as the first `did:web:` in its `alsoKnownAs` list.

## Rotating Storage Keys

To rotate a storage key, copy the value from one key to another, then publish an announcement of the new key. This announcement is just like any other post announcement, it just has a different storage key than the previous announcement. Keep the old key live during the handover and don't reuse keys, even after deletion.

During rotation, there is a possibility that others see the changed object as deleted before receiving the new announcement and seeing it as restored. Usually, the reader will learn about the new key within a single poll.

Do not rotate an object's key and delete it at same time. A deletion can miss a key announced after it checks the author's personal inbox. The protocol doesn't coordinate these operations across devices.
