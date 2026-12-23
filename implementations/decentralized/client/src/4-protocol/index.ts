import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  GraffitiErrorTooLarge,
  type Graffiti,
  type GraffitiObject,
  type GraffitiObjectBase,
  type GraffitiObjectStream,
  type GraffitiObjectUrl,
  type GraffitiPostObject,
  type GraffitiReadOptions,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import {
  cloneGraffitiData,
  compileGraffitiObjectSchema,
  DEFAULT_DISCOVER_MAX_SIZE,
  isActorAllowedGraffitiObject,
  isPostedObject,
  objectSize,
  fitsMaxSize,
  limitObjectSize,
  maskGraffitiObject,
  normalizeGraffitiReadOptions,
  unpackObjectUrl,
} from "@graffiti-garden/api/utilities";
import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import type { DIDDocument } from "did-resolver";
import { randomBytes } from "@noble/hashes/utils.js";
import * as Services from "../1-services/index.js";
import {
  AccountProviders,
  AuthorizationIssuers,
  DecentralizedIdentifiers,
  Inboxes,
  StorageBuckets,
} from "../1-services/src/index.js";
import type * as Primitives from "../2-primitives/index.js";
import {
  AllowedAttestations,
  ChannelAttestations,
  ContentAddresses,
  PersonalChannelMasks,
} from "../2-primitives/src/index.js";
import { KeyedQueue } from "../0-shared/keyed-queue.js";
import { mapConcurrent } from "../0-shared/map-concurrent.js";
import { equalBytes } from "../0-shared/equal-bytes.js";
import { transformSchema } from "../0-shared/schema.js";
import type * as Encodings from "../3-encodings/index.js";
import {
  StringEncoder,
  StorageRecordEncoder,
  ObjectUrlEncoder,
  InboxPayloadEncoder,
} from "../3-encodings/src/index.js";
import { encodingMethods, primitiveMethods } from "./src/methods.js";
import { Handles } from "./src/accounts/handles.js";
import { Sessions, type AuthorizedService } from "./src/accounts/sessions/index.js";
import { Login } from "./src/accounts/login/index.js";
import {
  extractPersonalInboxFromDID,
  extractStorageBucketFromDID,
} from "./src/accounts/endpoints.js";
import { type PostData, maxRecordBytes, postFields } from "./src/storage-records.js";
import {
  type DecodedAnnouncement,
  InvalidAnnouncement,
  checkTicketRecipient,
  objectFromDecodedAnnouncement,
  pairTicketsWithAttestations,
  type InboxAccess,
  type AnnouncementQuery,
  type AnnouncementResult,
  ObjectStorageKeys,
  ObjectMessages,
  type ObjectMessage,
  decodeDiscoveryCursor,
  encodeDiscoveryCursor,
  InboxPosition,
  RetryQueue,
  mergeInboxStreams,
} from "./src/announcements/index.js";
import { Media } from "./src/media.js";
import { Outbox, AlreadyDeleted, DeliveryProgress } from "./src/outbox/index.js";

export interface GraffitiDecentralizedOptions {
  /**
   * The default account provider offered for creating or choosing an account.
   * Defaults to https://graffiti.actor. Users can change it in-app.
   */
  defaultAccountProviderEndpoint?: string;
  /**
   * The default inboxes used in discovery queries when no session is provided.
   */
  defaultInboxEndpoints?: string[];
  /**
   * The time, in milliseconds, to wait before broadcasting a post to
   * remote servers and other users. Defaults to 0.
   *
   * If a posted object is deleted within the grace period, it never
   * reaches remote servers. Calling `flush` skips the wait.
   * Deletions have no grace period.
   */
  gracePeriod?: number;
  /**
   * By default, logging in to a service provider keeps the current page in browser
   * history so the user can press "Back" to return to it. However, Graffiti is often
   * served through the [data guard](https://github.com/graffiti-garden/graffiti/tree/main/wrappers/data-guard)
   * which already added a redirect to the stack: app -> guard -> provider.
   * In such cases set `replaceInitialLoginHistoryEntry: true` so pressing back
   * takes you directly back to the app, not to the guard
   */
  replaceInitialLoginHistoryEntry?: boolean;
}

/**
 * A decentralized implementation of the
 * [Graffiti API](https://api.graffiti.garden/classes/Graffiti.html).
 */
export class Protocol implements Graffiti {
  // ── BEGIN  Services ──────────────────────────────────────────────
  // These are the interfaces to the various server components that make up Graffiti.
  // None of them refer to a specific server, but facilitate communication to
  // independent instances of particular server types. These services can be assumed
  // to be implemented efficiently with caching, concurrency deduplication, batching, etc.
  //
  // Decentralized identifiers (DIDs) are used to represent actors and handles.
  // A DID can be resolved into a document. An actor's document points to
  // their handle and their other services. An actor can migrate from one
  // service provider to another by changing what their actor document points to.
  readonly dids: Services.DecentralizedIdentifiers = new DecentralizedIdentifiers();
  // Storage buckets are key-value stores. They are used to store Graffiti objects.
  // Someone can verify that an actor produced an object by checking if the object
  // is in the storage bucket pointed to by the actor's DID document. Deleting
  // the bytes ends the proof. Inboxes and readers may still retain copies.
  readonly buckets: Services.StorageBuckets = new StorageBuckets();
  // Inboxes are used to announce objects to others and send hints about their deletion.
  // Each actor has a personal inbox where they are notified about private objects
  // with allowed lists. An actor must also announce to and query one or more shared
  // inboxes to advertise and discover public objects.
  readonly inboxes: Services.Inboxes = new Inboxes();
  // An authorization issuer establishes credentials to inboxes and/or buckets
  // via a login flow.
  readonly authorizationIssuers: Services.AuthorizationIssuers =
    new AuthorizationIssuers();
  // An account provider streamlines the process of creating a cohesive
  // account from its many component services.
  readonly accountProviders: Services.AccountProviders = new AccountProviders();
  // ── END    Services ──────────────────────────────────────────────

  // ── BEGIN  Primitives ────────────────────────────────────────────
  // These are the cryptographic operations that we use to glue these
  // services together without leaking auxiliary information.
  // Each primitive requires specifying a method, like "hmac:sha2-256".
  // Additional methods may be introduced in the future for each primitive
  // to account for new cryptographic threats, like quantum computers or AI.
  //
  // A content address lets a reader check that the bucket bytes match an object URL.
  readonly contentAddresses: Primitives.ContentAddresses = new ContentAddresses();
  // Attestations prove someone's knowledge of a channel or someone's
  // presence on an allowed list without revealing channels or
  // allowed lists to others.
  readonly channelAttestations: Primitives.ChannelAttestations =
    new ChannelAttestations();
  readonly allowedAttestations: Primitives.AllowedAttestations =
    new AllowedAttestations();
  // A sender and recipient can derive the same personal inbox lookup key
  // from the channel name and the recipient's actor ID.
  private readonly personalChannelMasks: Primitives.PersonalChannelMasks =
    new PersonalChannelMasks();
  // ── END    Primitives ────────────────────────────────────────────

  // ── BEGIN  Encoders ──────────────────────────────────────────────
  // These convert data used within the protocol to and from standardized
  // encoded representations. Strings, records and inbox payloads identify
  // their encoding method. An object URL carries the encoded content address.
  //
  // A string encoder converts bytes to a string.
  readonly stringEncoder: Encodings.StringEncoder = new StringEncoder();
  // A storage record holds the object's value and attestations in its author's bucket.
  readonly storageRecordEncoder: Encodings.StorageRecordEncoder =
    new StorageRecordEncoder();
  // An object URL combines the author's DID with the record's content address.
  readonly objectUrlEncoder: Encodings.ObjectUrlEncoder = new ObjectUrlEncoder();
  // An inbox payload points readers to a stored record or announces a possible deletion.
  readonly inboxPayloadEncoder: Encodings.InboxPayloadEncoder =
    new InboxPayloadEncoder();
  // ── END    Encoders ──────────────────────────────────────────────

  // ── BEGIN  Accounts ──────────────────────────────────────────────
  // The handles module links human-readable account identifiers (handles)
  // to their underlying DIDs (actors).
  readonly handles = new Handles(this.dids);
  // The sessions module obtains and stores one token per authorization
  // issuer. It looks up which token to use for each bucket and inbox.
  readonly sessions = new Sessions({
    dids: this.dids,
    storageBuckets: this.buckets,
    inboxes: this.inboxes,
    accountProviders: this.accountProviders,
    authorizationIssuers: this.authorizationIssuers,
  });

  readonly loginUI: Login;
  // ── END    Accounts ──────────────────────────────────────────────

  // ── BEGIN  Client state ──────────────────────────────────────────
  // To verify an object exists, we check its author's bucket.
  // To verify it has been deleted, we need to remember the key(s)
  // we found it under in the bucket. Otherwise anyone could convince
  // us that an object is deleted by pointing us to an empty key.
  // This module remembers the storage keys associated with object URLs.
  readonly objectStorageKeys = new ObjectStorageKeys();
  // When objects are deleted, the Graffiti API requires us to
  // return the original object as the reader saw it, so callers
  // upstream can route the deletion appropriately.
  // To reconstruct the object, we remember which inbox message
  // each reader learned of it from. This lets us retrieve metadata
  // that is only stored in the inbox.
  readonly objectMessages = new ObjectMessages();

  private readonly outbox: Outbox<PostData>;
  private readonly defaultInboxEndpoints: string[];
  // ── END    Client state ──────────────────────────────────────────

  constructor(options?: GraffitiDecentralizedOptions) {
    this.defaultInboxEndpoints = options?.defaultInboxEndpoints ?? [
      "https://graffiti.actor/i/shared",
    ];

    if (options?.replaceInitialLoginHistoryEntry)
      this.sessions.initialAuthorizationNavigation = "replace";

    // The login module presents the login and account creation UI.
    this.loginUI = new Login(
      this.sessions,
      this.handles,
      options?.defaultAccountProviderEndpoint ?? "https://graffiti.actor",
    );

    // The outbox manages outgoing posts or deletes.
    // With the outbox, posts and deletes resolve immediately
    // and are processed by the outbox in the background. The outbox
    // makes in-progress changes visible to get and discover, and it
    // also handles retries on failed outgoing requests.
    this.outbox = new Outbox<PostData>(
      this.sessionEvents,
      {
        post: (post, session, deliveryProgress) =>
          this.sessions.withSessionErrors(session, () =>
            this.publishRecord(post, session, deliveryProgress),
          ),
        delete: (deletion, session, deliveryProgress) =>
          this.sessions.withSessionErrors(session, () =>
            this.deleteRecord(deletion, session, deliveryProgress),
          ),
      },
      options?.gracePeriod,
    );
  }

  // ── BEGIN  Finding services ────────────────────────────────────────────────
  // These are some helpers to resolve service endpoints for the logged-in
  // actor and other actors.

  /** Find the inboxes to use in searching for announcements. */
  private inboxesFor(session?: GraffitiSession | null, author?: string): InboxAccess[] {
    // Guests read from the default shared inboxes
    if (!session)
      return this.defaultInboxEndpoints.map((serviceEndpoint) => ({ serviceEndpoint }));

    // Logged-in readers use inboxes in their session
    const { personalInbox, sharedInboxes } = this.sessions.resolveSession(session);
    const personal = { ...personalInbox, personalActor: session.actor };

    // When looking up our own object by URL, only our personal copy
    // has all the channels and recipient tickets.
    return author === session.actor ? [personal] : [personal, ...sharedInboxes];
  }

  /** Get an actor's bucket */
  async bucketFor(actor: string) {
    let document: DIDDocument;
    try {
      document = await this.dids.resolve(actor);
    } catch (cause) {
      // This catches a `GraffitiErrorNotFound` that could otherwise
      // be interpreted as telling us an object cannot be found.
      // The DID may simply be offline.
      throw new Error(`Could not resolve ${actor}`, { cause });
    }

    const endpoint = extractStorageBucketFromDID(document)?.serviceEndpoint;
    if (typeof endpoint !== "string")
      throw new Error(`Actor ${actor} has no valid storage bucket endpoint`);
    return endpoint;
  }

  /** Get an actor's personal inbox */
  private async personalInboxFor(actor: string) {
    const document = await this.dids.resolve(actor);
    const endpoint = extractPersonalInboxFromDID(document)?.serviceEndpoint;
    if (typeof endpoint !== "string")
      throw new Error(`Actor ${actor} has no valid personal inbox endpoint`);
    return endpoint;
  }
  // ── END    Finding services ────────────────────────────────────────────────

  // ── BEGIN  Posting objects ─────────────────────────────────────────────────

  /** A content address immutably links an object's URL to the bytes that go in a bucket */
  private async encodeContentAddress(bytes: Uint8Array) {
    const address = await this.contentAddresses.register(
      primitiveMethods.contentAddress,
      bytes,
    );
    return this.stringEncoder.encode(encodingMethods.string, address);
  }

  /**
   * Prepare everything needed to publish a post without contacting any servers.
   * We can return its final URL optimistically to the app before uploading the record.
   */
  async prepareForStorage<Schema extends JSONSchema>(
    draft: GraffitiPostObject<Schema>,
    actor: string,
    kind?: Encodings.RecordKind,
  ) {
    // Take a snapshot before the caller can change the draft during an await.
    const object = postFields(cloneGraffitiData(draft));

    // Create an attestation that the object is associated
    // with a set of channels without leaking those channels
    // to people who do not already know them
    const channelAttestation = await this.channelAttestations.attest(
      primitiveMethods.channelAttestation,
      actor,
      object.channels,
    );

    const record: Encodings.StorageRecord = {
      kind,
      value: object.value,
      channelAttestation,
    };
    let allowedTickets: Uint8Array[] | undefined;

    // If the object is private...
    if (Array.isArray(object.allowed)) {
      // Create an attestation that the object's allowed list
      // includes the given actors, without revealing the
      // presence of an actor on the list to anyone except
      // that actor themselves. Each actor will receive a
      // "ticket" that they can use to verify their own membership
      // on the allowed list.
      const proofs = await Promise.all(
        object.allowed.map(async (allowedActor) =>
          this.allowedAttestations.attest(
            primitiveMethods.allowedAttestation,
            allowedActor,
          ),
        ),
      );
      record.allowedAttestations = proofs.map(({ attestation }) => attestation);
      allowedTickets = proofs.map(({ ticket }) => ticket);
    }

    // The bucket record holds the value and attestations.
    // Its tickets will be distributed to individual recipients via their inboxes
    const recordBytes = await this.storageRecordEncoder.encode(
      encodingMethods.storageRecord,
      record,
    );

    // Derive the content address associated with the record
    const contentAddress = await this.encodeContentAddress(recordBytes);
    // And use it to compute the object's URL
    const url = this.objectUrlEncoder.encode(actor, contentAddress);

    // The object is going to be stored under a random key that is distinct from
    // its content address. This allows us to rotate storage locations - copying
    // the bytes to a new key and reannouncing it.
    //
    // For objects with allowed lists, the separation of key and URL means that
    // learning an object's URL (which is easy to share accidentally) does not
    // implicitly grant a capability to read it.
    //
    // Keys should always be random and never reused for different
    // records, even after deletion. Reusing a key might result in its object
    // not being discoverable.
    //
    // The outbox uses the same key each time it retries a post.
    const key = await this.stringEncoder.encode(
      encodingMethods.string,
      randomBytes(32),
    );
    return {
      object: { ...object, actor, url } as GraffitiObject<Schema>,
      storageReference: { key, size: recordBytes.byteLength },
      recordBytes,
      kind,
      ...(allowedTickets ? { allowedTickets } : {}),
    };
  }

  // TODO: this should be moved under publishRecord
  post = async <Schema extends JSONSchema>(
    draft: GraffitiPostObject<Schema>,
    session: GraffitiSession,
  ) => {
    this.sessions.resolveSession(session);

    // Compute the final URL and attestations without publishing anything.
    const { object, ...data } = await this.prepareForStorage<Schema>(
      draft,
      session.actor,
      "object",
    );

    // Have the outbox handle writing the post out to the remote services.
    // Under the hood this calls this.publishRecord
    await this.outbox.post({ object, data }, session);
    return object;
  };

  private sampleContentAddress?: Promise<string>;
  sizeOf: Graffiti["sizeOf"] = async (object, session) => {
    if (isPostedObject(object)) return objectSize(object);

    // If the object is not yet posted, and therefore does not
    // have a URL or actor, we can upper bound its size

    // Without the author's DID we can't bound the length of the URL.
    // (currently there is no limit on the size of an actor DID)
    if (!session) return Infinity;

    // The content address encoder is fixed width and the string encoder
    // returns a fixed width for a given input size. Therefore, we can
    // create a fake URL from a given session.
    const { actor } = session;
    this.sampleContentAddress ??= this.encodeContentAddress(new Uint8Array());
    return objectSize({
      ...postFields(object),
      actor,
      url: this.objectUrlEncoder.encode(actor, await this.sampleContentAddress),
    });
  };

  flush: Graffiti["flush"] = async (url, session) => {
    // If there's nothing pending at this URL, flush needs no session.
    await this.outbox.flush(url, () => {
      this.sessions.resolveSession(session);
      return session;
    });
  };
  // ── END    Posting objects ─────────────────────────────────────────────────

  // ── BEGIN  Inbox pins ──────────────────────────────────────────────────────
  // Pins mark messages in inboxes for retaining. They exist largely as a spam
  // prevention measure - a pin is an explicit claim: "I want to keep this here".
  // Depending on the inbox implementation, these can be used to meter accounts or
  // run a background process in the client to keep external trackers alive.
  //
  // It is an author's responsibility to pin messages they send to personal and
  // shared inboxes while it is a reader's responsibility to pin messages they
  // verify in their own personal inbox.
  //
  // Pins are best effort and it is an inbox service's job to keep a pin alive
  // and retry it if it fails. A failure cannot undo a publication or a read.

  /** Retain messages from the reader's personal inbox. */
  private async pinPersonalMessages(
    { personalActor, serviceEndpoint, token }: InboxAccess,
    messages: Omit<Services.InboxMessage, "payload">[],
  ) {
    if (!personalActor || !token) return;

    await Promise.all(
      messages.map(async ({ messageId, pinnedByMe }) => {
        if (!pinnedByMe) await this.inboxes.pin(serviceEndpoint, messageId, token);
      }),
    );
  }
  // ── END    Inbox pins ──────────────────────────────────────────────────────

  // ── BEGIN  Publication ─────────────────────────────────────────────────────

  /**
   * Inboxes index messages by objects. To enable migration, personal inboxes
   * export the channel identifiers they index. Therefore, we cannot send the
   * actual channel names to personal inboxes without leaking channels to
   * recipients who do not already know them.
   *
   * Instead, we mask each channel to a recipient-specific name.
   * Making the masks recipient-specific avoids unnecessary between-recipient
   * channel correlation and ensures a recipient cannot claim to post
   * to someone else about a channel they do not already know.
   */
  private maskPersonalChannels = (recipient: string, channels: string[]) =>
    Promise.all(
      channels.map(async (channel) => {
        const mask = await this.personalChannelMasks.mask(
          primitiveMethods.personalChannelMask,
          recipient,
          channel,
        );
        return this.stringEncoder.encode(encodingMethods.string, mask);
      }),
    );

  /** Announce an object's creation or deletion to inboxes. */
  private async announce(
    { object, postData }: { object: GraffitiObjectBase; postData?: PostData },
    author: { personalInbox: AuthorizedService; sharedInboxes: AuthorizedService[] },
    outboxDeliveryProgress?: DeliveryProgress<PostData>,
  ) {
    // The delivery progress remembers which destinations still need an announcement
    const deliveryProgress = outboxDeliveryProgress ?? new DeliveryProgress<PostData>();

    const { actor, channels, allowed, url: objectUrl } = object;
    // Announcing a deletion just needs the object URL
    const isPost = postData !== undefined;

    // If we are posting, we need a pointer to the object in storage.
    // Otherwise, deletion hints just get the object URL.
    const payload: Encodings.InboxPayload = isPost
      ? { objectUrl, storageReference: postData.storageReference, kind: postData.kind }
      : { objectUrl };
    if (isPost && allowed === null) payload.allowed = null;

    // Keep track of messages to pin. We can pin copies sent to inboxes
    // we have an authorized session with. Deletion hints can expire
    const messagesToPin: { inbox: AuthorizedService; messageId: string }[] = [];
    const sendToInbox = async (
      { serviceEndpoint, token }: InboxAccess,
      index: GraffitiObjectBase,
      copy: Encodings.InboxPayload,
    ) => {
      // Encode the payload to be sent as an opaque blob of bytes.
      const bytes = this.inboxPayloadEncoder.encode(encodingMethods.inboxPayload, copy);
      const messageId = await this.inboxes.send(serviceEndpoint, index, bytes);

      // Only pin if we are posting. Deletion hints can expire.
      // TODO: inbox cursor expiration should be related to the lifetime
      // of an unpinned message so we know that if the cursor doesn't expire,
      // we get all relevant updates.
      if (isPost && token !== undefined)
        messagesToPin.push({ inbox: { serviceEndpoint, token }, messageId });
    };

    // 1. Save the key in our own inbox before giving it to anyone else.
    // If publication is interrupted, we can still find the key to delete it.
    const sentToAuthor = await deliveryProgress.send(actor, async () => {
      const index = {
        ...object,
        channels: await this.maskPersonalChannels(actor, channels),
      };
      const copy = { ...payload }; // The payload sent to our own inbox
      if (isPost) {
        // Only the author's payload includes the actual channel names.
        // Otherwise, we would not be able to recover them from attestations
        // alone on other devices.
        if (channels.length) copy.channels = channels;

        // The author keeps every ticket in the order of the stored attestations.
        // This can be used to verify the correctness of a complete storage record
        if (allowed) {
          const tickets = postData.allowedTickets;
          if (tickets?.length !== allowed.length)
            throw new Error("Expected one ticket per allowed actor");
          copy.allowed = allowed.map((actor, i) => ({ actor, ticket: tickets[i] }));
        }
      }
      await sendToInbox(author.personalInbox, index, copy);
    });

    // On a post, we require that the announcement is sent to our own inbox first
    // so we can recover its storage key.
    // However, on deletions, there is no order dependency and
    // we can continue on to announcing the deletion hint elsewhere. The outbox
    // will retry a failed send to our own inbox in the background
    if (isPost && !sentToAuthor) throw deliveryProgress.firstError;

    // 2. Send to the other recipients or to our shared inboxes.
    if (allowed) {
      await Promise.all(
        allowed.map(async (recipient, index) => {
          // We already sent our copy, don't send another one
          if (recipient === actor) return;

          // Remember the actor even if looking up their inbox fails.
          await deliveryProgress.send(recipient, async () => {
            const serviceEndpoint = await this.personalInboxFor(recipient);
            const masked = await this.maskPersonalChannels(recipient, channels);
            const copy = { ...payload };
            if (isPost) {
              // A recipient gets just their ticket and its position in the attestation
              const ticket = postData.allowedTickets?.[index];
              if (!ticket) throw new Error("Missing ticket for recipient");
              copy.allowed = { actor: recipient, ticket, index };
            }
            await sendToInbox(
              { serviceEndpoint },
              { ...object, channels: masked, allowed: [recipient] },
              copy,
            );
          });
        }),
      );
    } else {
      const accepted = await Promise.all(
        author.sharedInboxes.map((inbox) =>
          deliveryProgress.send(inbox.serviceEndpoint, () =>
            sendToInbox(inbox, object, payload),
          ),
        ),
      );
      // Direct writes (including media) have no outbox to retry missed sends.
      // They need at least one shared copy. The outbox requires all of them.
      if (isPost && !outboxDeliveryProgress && !accepted.some(Boolean))
        throw deliveryProgress.firstError ?? new Error("No shared inbox available");
    }

    // Pin all the messages we can
    await Promise.all(
      messagesToPin.map(({ inbox, messageId }) =>
        this.inboxes.pin(inbox.serviceEndpoint, messageId, inbox.token),
      ),
    );
  }

  /**
   * Post an object, saving progress along the way to restore with
   * the outbox if things fail and need a retry.
   */
  async publishRecord(
    { object, data: postData }: { object: GraffitiObjectBase; data: PostData },
    session: GraffitiSession,
    deliveryProgress?: DeliveryProgress<PostData>,
  ) {
    const { key } = postData.storageReference;

    // Make sure we are still posting from the same account (in case there
    // is a gap between preparing the post and publishing it)
    if (
      object.actor !== session.actor ||
      this.objectUrlEncoder.decode(object.url).actor !== session.actor
    )
      throw new GraffitiErrorForbidden("Cannot publish another actor's object");

    const { serviceEndpoint, token } =
      this.sessions.resolveSession(session).storageBucket;

    if (postData.recordBytes) {
      // Put the encoded record in storage under its random key
      await this.buckets.put(serviceEndpoint, key, postData.recordBytes, token);

      // Now that we have uploaded, remove the bytes from the postData that's passed
      // around so that the outbox does not attempt to re-upload the object. Doing so
      // once we start announcing could accidentally restore a deleted post
      const { recordBytes, ...postMetadata } = postData;

      // Save our progress in the outbox
      try {
        await deliveryProgress?.save(postMetadata);
      } catch (error) {
        // Roll back since we haven't announced yet. This avoids leaving
        // an unreachable upload.
        await this.buckets.delete(serviceEndpoint, key, token).catch(console.warn);
        throw error;
      }
    } else if (!(await this.buckets.has(serviceEndpoint, key))) {
      throw new AlreadyDeleted("The uploaded post has been removed");
    }

    // Announce it to the inboxes. If we lose the reply, someone may still
    // have received the announcement, so the outbox leaves the record in place.
    const author = this.sessions.resolveSession(session);
    await this.announce({ object, postData }, author, deliveryProgress);
  }

  // ── END    Publication ─────────────────────────────────────────────────────

  // ── BEGIN  Reading from inboxes ────────────────────────────────────────────

  /** Decode a post announcement or a deletion hint. */
  private decodeAnnouncement({
    messageId,
    pinnedByMe,
    payload,
  }: Services.InboxMessage) {
    try {
      const decoded = this.inboxPayloadEncoder.decode(payload);

      // If there is no storage reference, this is just a deletion hint
      if (!decoded.storageReference) return decoded;

      // Otherwise, also decode the URL into its components,
      // which we need to process regular announcements
      const address = this.objectUrlEncoder.decode(decoded.objectUrl);
      return { ...decoded, ...address, messageId, pinnedByMe };
    } catch (cause) {
      throw new InvalidAnnouncement("Invalid inbox message metadata", { cause });
    }
  }

  /** Check that an announcement matches a storage record. */
  private async verifyAnnouncement(
    /** Decoded announcement from {@link decodeAnnouncementPayload} */
    decoded: DecodedAnnouncement,
    /** The bytes retrieved from the author's storage bucket */
    recordBytes: Uint8Array,
    /** The actor reading the announcement, if signed in. */
    recipient: string | null,
    /** Include the channels we're looking for. */
    channels: string[] = [],
  ) {
    const { actor: author, contentAddress, storageReference, allowed } = decoded;
    try {
      // The announcement must be honest about the actual size of the record
      if (recordBytes.byteLength !== storageReference.size)
        throw new Error("Announced size does not match the stored record");

      // Make sure the object content address matches the object content
      const expectedContentAddress = await this.stringEncoder.decode(contentAddress);
      const contentAddressMethod =
        await this.contentAddresses.getMethod(expectedContentAddress);
      const computedContentAddress = await this.contentAddresses.register(
        contentAddressMethod,
        recordBytes,
      );
      if (!equalBytes(computedContentAddress, expectedContentAddress))
        throw new Error("Content address is invalid");

      // Decode the stored record only after verifying its address.
      const record = this.storageRecordEncoder.decode(recordBytes);
      // The announcement and stored record must agree on the kind.
      if (record.kind !== decoded.kind)
        throw new Error("Announced kind does not match the stored record");

      const { value, channelAttestation, allowedAttestations } = record;

      // Pack the actual object together from the decoded announcement and stored value
      const object = objectFromDecodedAnnouncement(decoded, value);

      // Verify the channels we searched for and the ones claimed in the announcement
      // match the channel attestation in the record. Channels are included in
      // announcements to ourselves for recovery.
      const candidates =
        recipient === author ? object.channels : [...object.channels, ...channels];
      const match = await this.channelAttestations.match(
        channelAttestation,
        author,
        candidates,
      );
      const attested = new Set(match.channels);
      if (!object.channels.every((channel) => attested.has(channel)))
        throw new Error("Claimed channels do not match the attestation");
      if (recipient === author && !match.complete)
        throw new Error("The author's copy must include all channels");
      if (recipient !== author) object.channels = [...attested];

      // Match attestations, actors, and tickets depending on how they were packed
      const pairs = pairTicketsWithAttestations(allowed, allowedAttestations);
      for (const { attestation, actor: allowedActor, ticket } of pairs) {
        // For each, ensure that the attestation is valid
        if (
          !(await this.allowedAttestations.validate(attestation, allowedActor, ticket))
        )
          throw new Error("Invalid allowed attestation for recipient");
      }

      return object;
    } catch (cause) {
      throw new InvalidAnnouncement("Invalid inbox object", { cause });
    }
  }

  /**
   * Resolve an announcement by fetching the
   * referenced storage record, or using it from the cache if possible, and
   * then verifying that the record matches the announcement using
   * {@link verifyAnnouncement}
   *
   * Returns the object and resolution metadata on success, `{ keyMissing: true }`
   * in the case of a possible deletion, errors for invalid or unavailable
   * announcements, and undefined for announcements that can be ignored.
   */
  async resolveAnnouncement(
    decoded: DecodedAnnouncement,
    endpoint: string,
    query: AnnouncementQuery,
  ): Promise<AnnouncementResult> {
    const { recipient, channels, kind = "object" } = query;
    const { objectUrl: url, storageReference, messageId, pinnedByMe } = decoded;

    if (decoded.kind && decoded.kind !== kind) return;

    // Bound the download before asking the bucket for any bytes. The
    // caller checks the size of the object as the reader will see it.
    if (storageReference.size > maxRecordBytes(query.maxSize)) return;

    const storageKey = storageReference.key;

    // Look up whether we've already seen the object and its storage key.
    const cached = await this.objectStorageKeys.lookup(url);
    const known = cached.keys?.includes(storageKey) ?? false;

    // Reject malformed addresses before contacting the author's services.
    if (!known) {
      try {
        const address = await this.stringEncoder.decode(decoded.contentAddress);
        await this.contentAddresses.getMethod(address);
      } catch (cause) {
        return { error: new InvalidAnnouncement("Invalid content address", { cause }) };
      }
    }

    // If we haven't already seen this key (!known),
    // then we force the bucket to refresh and confirm it's there.
    // This prevents an announcement from being able to restore a deleted item
    // that has left our other caches but is still cached in the bucket.
    // Also refresh if explicitly requested by the caller.
    const refresh = !known || query.refreshBucket === true;

    let object: GraffitiObjectBase;
    try {
      // Ensure that the announcement is for the intended recipient
      checkTicketRecipient(decoded, recipient);

      // The existence and contents of the record in the bucket
      // establish the object's validity without signing keys.
      const bucket = await this.bucketFor(decoded.actor);
      const bytes = await this.buckets.get(bucket, storageKey, {
        maxBytes: storageReference.size,
        refresh,
      });
      // verify that the bucket contents match the announcement
      object = await this.verifyAnnouncement(decoded, bytes, recipient, channels);
    } catch (cause) {
      if (cause instanceof GraffitiErrorNotFound) {
        // If we haven't seen this key before, but have seen the object
        // under a different key, we don't gain any information:
        // anyone can supply a nonexistent key.
        if (!known && cached.keys?.length) return;

        // If we've already seen the object under this key, the 404
        // is evidence of deletion. Otherwise, another discovery may
        // have already confirmed the deletion and forgotten the key.
        if (known) await this.objectStorageKeys.forget(cached, storageKey);
        return { keyMissing: true };
      }
      if (cause instanceof GraffitiErrorTooLarge)
        return { error: new InvalidAnnouncement("Invalid inbox object", { cause }) };

      // Otherwise, don't throw an Invalid error, someone's storage bucket
      // may be temporarily offline (or we are). We can try again later.
      const error = cause instanceof Error ? cause : new Error(String(cause));
      return { error };
    }

    // Remember the message to be able to construct tombstones later
    await this.objectMessages.remember(url, {
      reader: recipient,
      endpoint,
      messageId,
    });

    // A concurrent deletion can remove the key during verification.
    // If that happened, check the bucket again before remembering it.
    const saved = await this.objectStorageKeys.remember(cached, storageKey);
    if (!saved) return this.resolveAnnouncement(decoded, endpoint, query);

    const source = { messageId, pinnedByMe, storageKey, refreshed: refresh };
    return { object, source };
  }
  // ── END    Reading from inboxes ────────────────────────────────────────────

  // ── BEGIN  Checking for deletions ──────────────────────────────────────────

  /**
   * Check whether an object's storage keys are still online.
   * Return true if all verified keys are missing, false if one still
   * exists, or undefined if we have no key history for this URL.
   */
  private async verifyDeletion(url: string): Promise<boolean | undefined> {
    // Look up the keys we have associated with this URL
    const cached = await this.objectStorageKeys.lookup(url);
    if (!cached.keys) return;
    if (cached.keys.length === 0) return true;

    // Check whether each key still exists
    const { actor } = this.objectUrlEncoder.decode(url);
    const bucket = await this.bucketFor(actor);
    for (const key of cached.keys) {
      // We are assuming the bytes of the key have already been verified
      // and that keys are not reused for different bytes. So all we need
      // to do is check whether it exists, and we can stop at the first live one
      if (await this.buckets.has(bucket, key)) return false;
      await this.objectStorageKeys.forget(cached, key);
    }

    // We may have learned of another key while checking the ones above.
    const current = await this.objectStorageKeys.lookup(url);
    return current.keys?.length === 0;
  }

  /**
   * Determine whether to report an object's deletion to a reader by
   * checking that the object has actually been deleted and checking
   * that the reader saw the object before.
   *
   * @returns Return undefined if there is nothing to report. Otherwise,
   *   a result indicates a possible deletion ocurred. If `confirmed` is
   *   true, all known storage keys are missing. If `confirmed` is false
   *   a partial cache eviction has left us without enough information to
   *   know for sure (downstream, this may result in a cursor expiration).
   *   If available, a possible deletion includes a reference to the message
   *   needed to reconstruct the object for a tombstone.
   */
  private async resolveDeletion(url: string, session?: GraffitiSession | null) {
    // Find a message that the reader originally saw.
    const reader = session?.actor ?? null;
    const messages = await this.objectMessages.lookup(url);
    const messageReference = messages?.find((saved) => saved.reader === reader);

    // If we have messages, but not for this reader, then its not important
    // for the reader to learn about the deletion. If the whole messages
    // list is missing, we may have lost it from the cache.
    if (messages && !messageReference) return;

    // Check whether any of the object's known keys are alive
    const deleted = await this.verifyDeletion(url);
    if (deleted === false) return;
    if (deleted === undefined) {
      // Ignore hints for objects we've never seen. If we remember the
      // message but lost the keys, we can't tell whether to retract it.
      if (!messageReference) return;
      return { confirmed: false, messageReference };
    }

    // Unpin the message if it came from our personal inbox.
    if (session && messageReference) {
      try {
        const { personalInbox } = this.sessions.resolveSession(session);
        const { endpoint, messageId } = messageReference;

        // Message IDs are only unique within the inbox they came from.
        if (endpoint === personalInbox.serviceEndpoint)
          await this.inboxes.unpin(endpoint, messageId, personalInbox.token);
      } catch (error) {
        // The reader may have logged out while we were checking the bucket.
        console.warn("Could not unpin personal inbox message:", error);
      }
    }
    return { confirmed: true, messageReference };
  }

  // ── END    Checking for deletions ──────────────────────────────────────────

  // ── BEGIN  URL lookup and deletion ─────────────────────────────────────────

  /** Decode an object URL - any invalid URLs are implicit 404s */
  private decodeObjectUrl(url: string) {
    try {
      return this.objectUrlEncoder.decode(url);
    } catch {
      throw new GraffitiErrorNotFound("Invalid object URL");
    }
  }

  /** Look up all the announcements about one object */
  private async *announcementsForUrl(
    { serviceEndpoint, token }: InboxAccess,
    url: string,
    refresh = true,
  ) {
    const messages = this.inboxes.query(
      serviceEndpoint,
      { url, schema: {} },
      { token, refresh },
    );
    for await (const message of messages) {
      try {
        const decoded = this.decodeAnnouncement(message);
        // Make sure the payload points to the right object URL
        if (decoded.objectUrl === url) yield decoded;
      } catch (cause) {
        // An invalid announcement shouldn't affect
        // other announcements, just skip it
        if (!(cause instanceof InvalidAnnouncement)) throw cause;
      }
    }
  }

  /**
   * Find verified announcements for a given URL from among the
   * reader's available inboxes. Returns the announced object,
   * the first inbox where it was found, and metadata about each
   * verified announcement in that inbox.
   * Returns undefined if no verified announcements are found.
   */
  private async lookupRecord(
    /**
     * Depending on whether we're getting or deleting an object,
     * we make different decisions about caching and error handling.
     * When getting an object, a single verified announcement is sufficient,
     * even if it came from the cache or part of the search failed.
     * To delete an object, we need to find every storage key, so we
     * refresh the inbox and fail if the search is incomplete.
     */
    operation: "get" | "delete",
    url: string,
    kind: Encodings.RecordKind,
    { session, refresh = false, maxSize }: GraffitiReadOptions,
  ) {
    const inboxes = this.inboxesFor(session, this.decodeObjectUrl(url).actor);

    // Establish a search plan for the inboxes
    // First, we will look through cached results, unless we are
    // specifically asked to refresh or need every key for deletion.
    const searches = [];
    const deleting = operation === "delete";
    if (!deleting && !refresh) {
      for (const inbox of inboxes) searches.push({ inbox, refreshInbox: false });
    }
    // Then, if we can't find anything in the cache, we search the inboxes normally
    for (const inbox of inboxes) searches.push({ inbox, refreshInbox: true });

    // On a get, if we retrieve empty results from some inboxes
    // and an error from others, the ones that error could be
    // holding results. Keep track of one of those errors to
    // throw in case there is no other result.
    let firstError: Error | undefined;

    // Have we seen a deletion hint or a missing storage key
    // in any of the inboxes so far?
    let shouldCheckDeletion = false;

    for (const { inbox, refreshInbox } of searches) {
      let object: GraffitiObjectBase | undefined;
      const sources = [];

      // Look up announcements for this URL in the inbox
      const announcements = this.announcementsForUrl(inbox, url, refreshInbox);

      // On a get, refresh the bucket if the inbox is being refreshed
      const refreshBucket = operation === "get" && refreshInbox;

      // Resolve the announcements concurrently, up to 128 at a time
      const query = { kind, recipient: session?.actor ?? null, maxSize, refreshBucket };
      const results = mapConcurrent(announcements, 128, async (decoded) => {
        if (!decoded.storageReference) {
          // Mark a deletion hint
          shouldCheckDeletion = true;
          return;
        }
        return this.resolveAnnouncement(decoded, inbox.serviceEndpoint, query);
      });

      try {
        for await (const result of results) {
          if (!result) continue;

          if ("object" in result) {
            // If the reader is not allowed it, just end now
            if (!isActorAllowedGraffitiObject(result.object, session)) return;

            object = result.object;
            sources.push(result.source);
          } else if ("keyMissing" in result) {
            shouldCheckDeletion = true;
          } else if (!(result.error instanceof InvalidAnnouncement)) {
            // Ignore invalid announcements. Keep the first service failure.
            firstError ??= result.error;
          }
        }
      } catch (cause) {
        if (cause instanceof Services.GraffitiErrorUnauthorized) throw cause;
        firstError ??= cause instanceof Error ? cause : new Error(String(cause));
      }

      // If we are deleting, throw any error we have - we need
      // to learn all the sources to remove them. But if we are
      // deleting, we can still get an announcement from one inbox
      // even if another errors
      if (deleting && firstError) throw firstError;

      if (!object) continue;

      // If we suspect deletion, check that the object is still there
      // before returning a cached copy.
      const hasFreshCopy = sources.some(({ refreshed }) => refreshed);
      if (!deleting && shouldCheckDeletion && !hasFreshCopy) {
        try {
          if (await this.verifyDeletion(url)) continue;
        } catch {
          // If the bucket is unavailable, get can still use the cached copy.
        }
      }

      return { object, inbox, sources };
    }

    // If we've gotten this far with no object, throw the error
    if (firstError) throw firstError;

    // Wait to unpin the original message until we've searched all the
    // inboxes. Another inbox may have announced a replacement key.
    if (!deleting && shouldCheckDeletion) await this.resolveDeletion(url, session);
  }

  /**
   * Get a graffiti object or media record.
   * When media is deprecated this will just be the implementation
   * of graffiti.get
   */
  async getRecord<Schema extends JSONSchema>(
    requestedKind: Encodings.RecordKind,
    urlOrObject: string | GraffitiObjectUrl,
    schema: Schema,
    options: GraffitiReadOptions,
  ) {
    const { session, maxSize } = options;
    const matchesSchema = await compileGraffitiObjectSchema(schema);
    const url = unpackObjectUrl(urlOrObject);

    // Check the session before serving even a local result.
    if (session) this.sessions.resolveSession(session);

    // See if the post is in our outbox. If it is, we can use it directly,
    // otherwise we need to look it up in the inboxes with lookupRecord
    const pending =
      requestedKind === "object" && (await this.outbox.changes.get(url, session));
    const found = pending
      ? { object: pending }
      : await this.lookupRecord("get", url, requestedKind, options);
    if (!found) throw new GraffitiErrorNotFound("Object not found");

    // Mask the Graffiti channels and allowed lists per the spec
    const visible = maskGraffitiObject(found.object, [], session?.actor);
    // And make sure the object isn't exceeding its max size
    await limitObjectSize(visible, maxSize);

    // Pin the object now that it is all verified but before we do
    // a final schema match. This ensures that we are not revealing
    // information to the inboxes about the schema
    if ("inbox" in found) await this.pinPersonalMessages(found.inbox, found.sources);

    if (!matchesSchema(visible))
      throw new GraffitiErrorSchemaMismatch(
        "Object exists but does not match the supplied schema",
      );
    return structuredClone(visible);
  }

  get = <Schema extends JSONSchema>(
    url: string | GraffitiObjectUrl,
    schema: Schema,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ) => {
    const readOptions = normalizeGraffitiReadOptions(options);
    return this.sessions.withSessionErrors(readOptions.session, () =>
      this.getRecord<Schema>("object", url, schema, readOptions),
    );
  };

  /**
   * Delete an object, saving progress along the way to restore with
   * the outbox if things fail and need a retry.
   */
  async deleteRecord(
    {
      object,
      data: outboxData,
      kind = "object",
    }: {
      object: GraffitiObjectBase;
      data?: PostData;
      kind?: Encodings.RecordKind;
    },
    session: GraffitiSession,
    deliveryProgress?: DeliveryProgress<PostData>,
  ) {
    const storedSession = this.sessions.resolveSession(session);
    const { url: objectUrl, actor: author } = object;
    if (
      author !== storedSession.actor ||
      this.decodeObjectUrl(objectUrl).actor !== author
    ) {
      throw new GraffitiErrorForbidden("Cannot delete another actor's object");
    }

    // Check if storage was already deleted.
    // If thats the case, only the failed announcements need to be retried
    if (deliveryProgress?.retryingSends) {
      await this.announce({ object }, storedSession, deliveryProgress);
      return object;
    }

    // 1. Find the storage keys in our own inbox. During a rotation,
    // several keys can hold the same object. Each announcement is
    // verified - anyone can send us an announcement and we don't want
    // to delete an unrelated key just because someone claimed it was for this object.
    const lookup = await this.lookupRecord("delete", objectUrl, kind, { session });
    const sources = lookup?.sources ?? [];
    const storageKeys = new Set(sources.map(({ storageKey }) => storageKey));

    // Also include any keys we verified earlier in case they
    // disappeared from the inboxes
    const { keys: keyHistory } = await this.objectStorageKeys.lookup(objectUrl);
    for (const key of keyHistory ?? []) storageKeys.add(key);

    // If we're deleting a post that's still in the outbox, we may
    // have uploaded it to the bucket but not yet announced it to
    // our inbox. The outbox still knows the key we uploaded it under.
    if (outboxData) storageKeys.add(outboxData.storageReference.key);

    // If we can't find any storage keys, there are two possibilities:
    // - We already deleted them all (keyHistory is empty)
    // - We don't know where the object is stored (keyHistory is undefined)
    // In the first case we can proceed with announcing the deletion.
    // In the second case, we have to fail.
    if (storageKeys.size === 0 && keyHistory === undefined)
      throw new Error("Could not find a storage key to confirm deletion");

    // 2. Delete every verified copy. The author may have moved buckets
    // since login, so check that our credentials are for the same bucket.
    const { serviceEndpoint, token } = storedSession.storageBucket;
    if ((await this.bucketFor(session.actor)) !== serviceEndpoint)
      throw new GraffitiErrorForbidden(
        "Your storage bucket has changed. Log in again to delete this object.",
      );
    for (const key of storageKeys) {
      await this.buckets.delete(serviceEndpoint, key, token);
      await this.objectStorageKeys.forget(objectUrl, key);
    }

    // 3. Find all announcements for this URL and release their pins
    // in the background so a slow inbox can't delay the deletion announcement.
    const { personalInbox, sharedInboxes } = storedSession;
    const inboxes = object.allowed
      ? [personalInbox]
      : [personalInbox, ...sharedInboxes];
    inboxes.forEach(async (inbox) => {
      try {
        // We already refreshed our personal inbox in lookupRecord
        const refresh = inbox !== personalInbox;

        const announcements = this.announcementsForUrl(inbox, objectUrl, refresh);
        for await (const announcement of announcements) {
          if (!announcement.storageReference) continue;

          await this.inboxes.unpin(
            inbox.serviceEndpoint,
            announcement.messageId,
            inbox.token,
          );
        }
      } catch (error) {
        console.warn("Could not unpin announcements:", error);
      }
    });

    // 4. Announce the deletion hint (an object with no storage reference)
    await this.announce({ object }, storedSession, deliveryProgress);
    return object;
  }

  delete: Graffiti["delete"] = (url, session) =>
    this.sessions.withSessionErrors(session, () => {
      this.sessions.resolveSession(session);
      return this.outbox.delete(unpackObjectUrl(url), session, () =>
        this.getRecord("object", url, {}, { session }),
      );
    });

  // ── END    URL lookup and deletion ─────────────────────────────────────────

  // ── BEGIN  Channel discovery ───────────────────────────────────────────────

  /** Look up a message by its ID in the given inbox */
  private async getAnnouncementByMessageId(
    { serviceEndpoint, token }: InboxAccess,
    messageId: string,
    url: string,
  ) {
    const message = await this.inboxes.getMessage(serviceEndpoint, messageId, {
      token,
    });
    // An inbox may be unable to retrieve a message by ID,
    // e.g. due to an evicted cache.
    if (!message) return;

    const decoded = this.decodeAnnouncement(message);
    if (
      message.messageId !== messageId ||
      decoded.objectUrl !== url ||
      !decoded.storageReference
    )
      throw new InvalidAnnouncement("Inbox message does not match the requested post");
    return decoded;
  }

  /** Reconstruct a deleted object for its tombstone. */
  private async reconstructDeletedObject(
    { recipient, channels, maxSize }: AnnouncementQuery,
    url: string,
    messageReference: ObjectMessage | undefined,
    inboxes: InboxAccess[],
  ) {
    const inbox = inboxes.find(
      ({ serviceEndpoint }) => serviceEndpoint === messageReference?.endpoint,
    );

    // If we don't have a reference to a message telling us about the object,
    // access to the message's inbox, or access to the message itself,
    // we cannot reconstruct the object and need to expire the cursor.
    // Among other possibilities, the cache may have been evicted
    if (!messageReference || !inbox)
      throw new GraffitiErrorCursorExpired("Missing original message");
    const decoded = await this.getAnnouncementByMessageId(
      inbox,
      messageReference.messageId,
      url,
    ).catch((error) => {
      if (!(error instanceof InvalidAnnouncement)) throw error;
    });
    if (!decoded) throw new GraffitiErrorCursorExpired("Missing original message");

    // Get the original bytes from the bucket cache, if possible
    try {
      const { key, size } = decoded.storageReference;
      if (decoded.kind === "media" || size > maxRecordBytes(maxSize)) return;
      checkTicketRecipient(decoded, recipient);
      const bucket = await this.bucketFor(decoded.actor);
      const bytes = await this.buckets.get(bucket, key, {
        maxBytes: size,
        refresh: false, // use the cache only, the original have been deleted
      });
      return await this.verifyAnnouncement(decoded, bytes, recipient, channels);
    } catch {
      throw new GraffitiErrorCursorExpired(
        "Missing announcement or value of deleted object",
      );
    }
  }

  /** Start or resume a Graffiti discovery */
  private async *discoverObjects<Schema extends JSONSchema>(
    input: { channels: string[]; schema: Schema } | string,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ): GraffitiObjectStream<Schema> {
    const reads = normalizeGraffitiReadOptions(options);
    const { session, refresh = true, maxSize = DEFAULT_DISCOVER_MAX_SIZE } = reads;
    const recipient = session?.actor ?? null;

    // Unpack the cursor, if used. It remembers what we're looking for, where
    // we left off in each inbox, and which announcements we still need to verify.
    let savedProgress;
    if (typeof input === "string") { // a cursor
      savedProgress = decodeDiscoveryCursor<Schema>(input, recipient);
      input = savedProgress;
    }
    const { channels, schema } = input;
    const {
      inboxCursors,
      pendingPostReads,
      deletionHints,
      outbox: previousOutbox,
    } = savedProgress ?? {};
    const isContinuation = savedProgress !== undefined;

    const inboxes = this.inboxesFor(session);
    for (const endpoint of Object.keys(inboxCursors ?? {})) {
      if (!inboxes.some((inbox) => inbox.serviceEndpoint === endpoint))
        throw new GraffitiErrorForbidden("Cursor does not match actor's inboxes");
    }

    // For each inbox, there is a sub-cursor tracking the read position
    // within that particular, as well as state tracking unverified messages
    // that need to be retrieved due to e.g., a storage bucket that was
    // offline previous or a client with a slow internet connection
    const inboxPositions: Record<string, InboxPosition> = {};
    const postRetries: Record<string, RetryQueue<{ id: string; url: string }>> = {};
    for (const { serviceEndpoint: endpoint } of inboxes) {
      inboxPositions[endpoint] = new InboxPosition(inboxCursors?.[endpoint]);
      postRetries[endpoint] = new RetryQueue<{ id: string; url: string }>(
        pendingPostReads?.[endpoint] ?? [],
        (post) => post.id, // how to uniquely identify the retry
      );
    }

    // We also track deletion announcements that need to be retried.
    // These are tracked globally rather than per-inbox because
    // whether an object is deleted is independent of which inbox announced it.
    const deletionRetries = new RetryQueue<{ url: string; origin: string }>(
      deletionHints ?? [],
      (hint) => hint.url,  // how to uniquely identify the retry
    );

    // As errors are encountered within the stream, turn them into events
    // stamped with the offending origin, so as not to disprupt other valid results
    const streamError = (origin: string, cause: unknown) => {
      this.sessions.forgetIfUnauthorized(cause, session);
      return {
        error: cause instanceof Error ? cause : new Error(String(cause)),
        origin,
      };
    };

    const protocol = this;

    /** Read announcements from a single inbox */
    async function* readInbox(inbox: InboxAccess, inboxSchema: JSONSchema) {
      const { serviceEndpoint, personalActor, token } = inbox;
      const position = inboxPositions[serviceEndpoint];

      // Retry any inbox results we couldn't verify before, outputting just
      // the message ID and object URL - waiting to retrieve the message
      // here would hold up the rest of this inbox.
      for (const { id, url } of postRetries[serviceEndpoint].due) {
        const post = { retry: true as const, messageId: id, objectUrl: url };
        yield { inbox, post };
      }

      // Filter by channels/schema or cursor
      let filter;
      if (position.previous !== undefined) {
        filter = { cursor: position.previous };
      } else {
        // If it's our personal inbox, mask the channels we're searching with,
        // just like we did with announce
        const searchChannels = personalActor
          ? await protocol.maskPersonalChannels(personalActor, channels)
          : channels;
        filter = { channels: searchChannels, schema: inboxSchema };
      }

      // Query the actual inbox and read its announcement messages
      const arrivals = protocol.inboxes.query(serviceEndpoint, filter, {
        token,
        refresh,
      });

      // When we finish reading, position.track remembers where we left off.
      for await (const message of position.track(arrivals)) {
        try {
          const announcement = protocol.decodeAnnouncement(message);
          if (announcement.storageReference) yield { inbox, post: announcement };
          else
            yield {
              deletionHint: { origin: serviceEndpoint, url: announcement.objectUrl },
            };
        } catch (error) {
          if (!(error instanceof InvalidAnnouncement)) throw error;
          yield { origin: serviceEndpoint, error };
        }
      }
    }

    /** Merge our individual inbox readers to read from all the inboxes */
    async function* announcements() {
      // The channels and allowed list in an inbox index can be broader
      // than the masked channels and allowed lists a reader will eventually
      // receive. Certain schemas like { properties: { channels: { maxItems: 1 } } }
      // might reject the index, but match the masked object. Therefore,
      // send only the parts of the schema the inbox can safely filter on.
      // The full schema is checked later on.
      const inboxSchema = transformSchema(schema).schema;

      // Mark deletion hints for retry
      for (const deletionHint of deletionRetries.due) yield { deletionHint };

      // Search the inboxes independently and merge their results together.
      // One slow inbox shouldn't hold up the rest from returning results.
      const streams = inboxes.map((inbox) => ({
        origin: inbox.serviceEndpoint,
        messages: readInbox(inbox, inboxSchema),
      }));
      for await (const item of mergeInboxStreams(streams)) {
        if (item.error) yield streamError(item.origin, item.error);
        else yield item;
      }
    }

    const query = { recipient, channels, maxSize };
    const matchesSchema = await compileGraffitiObjectSchema<Schema>(schema);

    // Compute Graffiti-based visibility rules, applied to objects and tombstones
    const requestedChannels = new Set(channels);
    const visibleToReader = async (object: GraffitiObjectBase) => {
      if (!isActorAllowedGraffitiObject(object, session)) return;
      if (!object.channels.some((channel) => requestedChannels.has(channel))) return;
      const visible = maskGraffitiObject(object, channels, recipient);
      if (await fitsMaxSize(visible, maxSize)) return visible;
    };

    // Track what we see over the course of discovery so
    // that we can skip announcing duplicates
    const seen = new Map<string, "live" | "deleted">();

    /**
     * Check a deletion hint or missing key. If we confirm the deletion,
     * return a tombstone for the original object if it matches this query.
     * If we can't reconstruct a required tombstone, expire the cursor.
     */
    const handleDeletion = async (url: string, origin: string) => {
      // Skip if we've already seen the deletion, or are waiting for a retry
      const previous = seen.get(url);
      if (previous === "deleted" || deletionRetries.isWaiting(url)) return;

      try {
        // We only need to produce a tombstone if we've already announced the object
        // or might have announced the object before this continue
        const needsTombstone = previous === "live" || isContinuation;

        // Even if we don't have a tombstone to announce, we still call
        // resolveDeletion to clear our cache of it so it is not accidentally
        // returned as still alive in a different query.
        const deletion = await this.resolveDeletion(url, session);

        // If the object is not actually deleted or we don't
        // need a tombstone, we can end now
        if (!deletion || !needsTombstone) return;

        // If we don't have enough information to confirm the deletion,
        // e.g. the cache expired, we need to expire the cursor
        if (!deletion.confirmed)
          throw new GraffitiErrorCursorExpired("Missing storage keys");

        // Otherwise, recontruct the original object
        const original = await this.reconstructDeletedObject(
          query,
          url,
          deletion.messageReference,
          inboxes,
        );

        // Mask the object and make sure it matches the query
        const object = original && (await visibleToReader(original));
        if (!object || !matchesSchema(object)) return;
        seen.set(url, "deleted");
        return { object, tombstone: true as const };
      } catch (cause) {
        if (cause instanceof GraffitiErrorCursorExpired) throw cause;

        // Unless the cursor is expired, there might be insufficient
        // evidence of the deletion and we can retry later on.
        deletionRetries.postpone({ url, origin });
        return streamError(origin, cause);
      }
    };

    /**
     * Verify an object's announcement, returning the matching object if it
     * exists, a tombstone if we find it was deleted, an error if relevant,
     * or undefined if there is nothing to report.
     */
    const handlePost = async (
      inbox: InboxAccess,
      post: DecodedAnnouncement | { retry: true; objectUrl: string; messageId: string },
    ) => {
      const { objectUrl: url, messageId } = post;
      const origin = inbox.serviceEndpoint;

      let announcementResult;
      try {
        // If we are retrying we need to refetch the message content itself
        const announcement =
          "retry" in post
            ? await this.getAnnouncementByMessageId(inbox, messageId, url)
            : post;
        // If we can no longer retrieve the announcement, abandon the retry.
        if (!announcement) return;

        // If the object is our own, but returned by a shared inbox rather
        // than our own personal inbox, skip it. The one in our own inbox
        // will have all of the object's channels.
        const isSharedInbox = inbox.personalActor === undefined;
        if (announcement.actor === recipient && isSharedInbox) return;

        announcementResult = await this.resolveAnnouncement(
          announcement,
          origin,
          query,
        );
      } catch (cause) {
        announcementResult = { error: cause };
      }

      // Pass through skippable results (e.g. objects that don't match query, etc.)
      if (!announcementResult) return;

      if ("error" in announcementResult) {
        // So long as the announcement is not invalid, we can retry it later on
        if (!(announcementResult.error instanceof InvalidAnnouncement))
          postRetries[origin].postpone({ id: messageId, url });

        return streamError(origin, announcementResult.error);
      }

      if ("keyMissing" in announcementResult) return handleDeletion(url, origin);

      // Mask the object according to Graffiti rules
      const object = await visibleToReader(announcementResult.object);
      if (!object) return;

      // Pin the object now that it is all verified but before we do
      // a final schema match. This ensures that we are not revealing
      // information to the inboxes about the schema
      await this.pinPersonalMessages(inbox, [announcementResult.source]);

      // Make sure this is not a duplicate announcement and matches the schema
      if (seen.get(url) === "live" || !matchesSchema(object)) return;
      seen.set(url, "live");
      return { object };
    };

    /**
     * Read from the inboxes, verifying announcements in paralell and
     * yielding as they are ready.
     */
    async function* inboxResults() {
      // Keep a per-URL queue so that we finish each announcement for a given URL
      // before processing the next. Otherwise, we might check a deletion before
      // learning where the object was stored, or return a cached object while
      // we're still verifying its deletion.
      // Other URLs and other discoveries can proceed independently.
      const byUrl = new KeyedQueue<string>();

      // Process the announcements in parallel, up to 128 at a time
      const results = mapConcurrent(announcements(), 128, async (item) => {
        if (item.error) return item;
        if (item.post) {
          const { inbox, post } = item;
          return byUrl.run(post.objectUrl, () => handlePost(inbox, post));
        }

        const { url, origin } = item.deletionHint;
        return byUrl.run(url, () => handleDeletion(url, origin));
      });

      try {
        for await (const result of results) {
          if (result) yield result;
        }
      } finally {
        // If the caller stops reading, don't start any more queued bucket reads.
        byUrl.close();
      }
    }

    // Include any pending posts or delets that are queued locally in the outbox
    const outbox = yield* this.outbox.changes.merge<Schema>(
      inboxResults(),
      { channels, schema, outbox: previousOutbox },
      reads,
    );

    // Package up each inbox's position, retries, and other state into
    // an opaque cursor for the next discovery to build on
    const cursor = encodeDiscoveryCursor(
      { channels, schema, scope: recipient, outbox },
      inboxPositions,
      postRetries,
      deletionRetries,
    );
    return { cursor };
  }

  discover: Graffiti["discover"] = (channels, schema, options) => {
    // Snapshot the query so it can't change once started
    const query = { channels: [...channels], schema: cloneGraffitiData(schema) };
    return this.discoverObjects(query, options);
  };

  continueDiscover = <Schema extends JSONSchema>(
    cursor: string,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ) => this.discoverObjects<Schema>(cursor, options);

  // ── END    Channel discovery ───────────────────────────────────────────────

  // ── BEGIN  Accounts ────────────────────────────────────────────────────────

  get sessionEvents() {
    return this.sessions.sessionEvents;
  }
  login: Graffiti["login"] = (...args) => this.loginUI.login(...args);
  logout: Graffiti["logout"] = (session, options) =>
    this.sessions.logout(session.actor, options);
  actorToHandle: Graffiti["actorToHandle"] = (...args) =>
    this.handles.actorToHandle(...args);
  handleToActor: Graffiti["handleToActor"] = (...args) =>
    this.handles.handleToActor(...args);

  // ── END    Accounts ────────────────────────────────────────────────────────

  // ── BEGIN  Media ───────────────────────────────────────────────────────────

  private readonly media = new Media(this);

  // Media will be deprecated soon.
  // A media descriptor follows the same storage and announcement rules as
  // an object. Its URL authenticates the descriptor. The separate file has
  // its own key and a size bound, with no content digest.
  postMedia: Graffiti["postMedia"] = (media, session) =>
    this.sessions.withSessionErrors(session, () =>
      this.media.postMedia(media, session),
    );
  getMedia: Graffiti["getMedia"] = (url, accept, options) => {
    const readOptions = normalizeGraffitiReadOptions(options);
    return this.sessions.withSessionErrors(readOptions.session, () =>
      this.media.getMedia(url, accept, readOptions),
    );
  };
  deleteMedia: Graffiti["deleteMedia"] = (url, session) =>
    this.sessions.withSessionErrors(session, () =>
      this.media.deleteMedia(url, session),
    );

  // ── END    Media ───────────────────────────────────────────────────────────
}

/** The public client checks arguments to the Graffiti API at runtime. */
export class GraffitiDecentralized extends GraffitiRuntimeTypes {
  constructor(options?: GraffitiDecentralizedOptions) {
    const protocol = new Protocol(options);
    // Widen here to avoid expanding the recursive Graffiti schema types a second time.
    super(protocol as Graffiti);
  }
}
