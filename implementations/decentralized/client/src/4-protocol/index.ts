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
  type GraffitiObjectStreamError,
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
  DiscoveryCursor,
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

  /** Revoke retention of a message from the reader's personal inbox */
  private async unpinPersonalMessages(
    session: GraffitiSession,
    endpoint: string,
    messages: Omit<Services.InboxMessage, "payload">[],
  ) {
    let personalInbox: AuthorizedService;
    try {
      personalInbox = this.sessions.resolveSession(session).personalInbox;
    } catch (error) {
      // The reader may have logged out while we were checking the bucket.
      console.warn("Could not unpin personal inbox messages:", error);
      return;
    }

    // Message IDs are only unique within the inbox they came from.
    if (endpoint !== personalInbox.serviceEndpoint) return;

    await Promise.all(
      // Don't use pinnedByMe like above:
      // A pin may still be pending even when pinnedByMe is false.
      messages.map(({ messageId }) =>
        this.inboxes.unpin(endpoint, messageId, personalInbox.token),
      ),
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
   * Returns the object and resolution metadata on success, a missing key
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
        return { missingKey: storageKey, wasVerified: known };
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
    const { keys } = await this.objectStorageKeys.lookup(url);
    if (!keys) return;

    // Check whether each key still exists
    const missingKeys = new Set<string>();
    const { actor } = this.objectUrlEncoder.decode(url);
    let bucket: string | undefined;
    for (const key of keys) {
      bucket ??= await this.bucketFor(actor);
      // We are assuming the bytes of the key have already been verified
      // and that keys are not reused for different bytes. So all we need
      // to do is check whether it exists, and we can stop at the first live one
      if (await this.buckets.has(bucket, key)) break;

      missingKeys.add(key);
    }

    // Forget the missing keys, returning true if no verified keys remain.
    return this.objectStorageKeys.forget(url, missingKeys);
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

    // Unpin the message
    if (session && messageReference)
      await this.unpinPersonalMessages(session, messageReference.endpoint, [
        messageReference,
      ]);
    return { confirmed: true, messageReference };
  }

  // ── END    Checking for deletions ──────────────────────────────────────────

  // ── BEGIN  URL lookup and deletion ─────────────────────────────────────────

  /** An invalid URL cannot identify an object for lookup or deletion. */
  private decodeObjectUrl(url: string) {
    try {
      return this.objectUrlEncoder.decode(url);
    } catch {
      throw new GraffitiErrorNotFound("Invalid object URL");
    }
  }

  /**
   * Look up the announcements for one object, including any deletion hints.
   * A bad announcement says nothing about the other copies.
   */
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
        if (!(cause instanceof InvalidAnnouncement)) throw cause;
      }
    }
  }

  /**
   * Find the first inbox with a verified announcement for this URL. A post can
   * have several announcements in one inbox, for example if the author
   * has rotated its storage key.
   *
   * Return the object, the inbox and the sources we verified in that inbox,
   * or undefined if none were found.
   */
  private async lookupRecord(
    operation: "get" | "delete",
    url: string,
    kind: Encodings.RecordKind,
    inboxes: InboxAccess[],
    { session, refresh = false, maxSize }: GraffitiReadOptions,
  ) {
    // A cached inbox can tell us where to find the object. To delete it
    // we need to check for any new keys announced by another device.
    const tryCachedInbox = operation === "get" && !refresh;
    if (tryCachedInbox) {
      // An empty list means we saw the last verified key disappear.
      // A refresh can still find a replacement.
      const { keys } = await this.objectStorageKeys.lookup(url);
      if (keys?.length === 0) return;
    }

    const missingKeys = new Set<string>();
    let hasInboxHint = false;
    let error: Error | undefined;

    const search = async (refreshInbox: boolean) => {
      for (const inbox of inboxes) {
        const sources = [];
        let object: GraffitiObjectBase | undefined;
        const query = {
          kind,
          recipient: session?.actor ?? null,
          maxSize,
          // After a 404, an older key may still have cached bytes. Check the
          // bucket before accepting those bytes as proof the object still exists.
          // Delete only needs to verify which keys held it.
          refreshBucket: operation === "get" && (refreshInbox || missingKeys.size > 0),
        };
        try {
          const announcements = this.announcementsForUrl(inbox, url, refreshInbox);
          const results = mapConcurrent(announcements, 128, async (decoded) => {
            if (!decoded.storageReference) {
              hasInboxHint = true;
              return;
            }
            // A fresh inbox query may reveal a new key for the same URL.
            // We don't need to check a missing key twice.
            if (missingKeys.has(decoded.storageReference.key)) return;
            return this.resolveAnnouncement(decoded, inbox.serviceEndpoint, query);
          });
          for await (const result of results) {
            if (!result) continue;
            if ("object" in result) {
              if (!isActorAllowedGraffitiObject(result.object, session)) continue;
              object = result.object;
              sources.push(result.source);
            } else if ("missingKey" in result) {
              if (result.wasVerified) missingKeys.add(result.missingKey);
            } else if (!(result.error instanceof InvalidAnnouncement)) {
              // Ignore invalid announcements. Keep the first service failure.
              error ??= result.error;
            }
          }
        } catch (cause) {
          // A later page can fail after we already verified a copy.
          if (cause instanceof Services.GraffitiErrorUnauthorized) throw cause;
          error ??= cause instanceof Error ? cause : new Error(String(cause));
        }
        if (object) return { object, inbox, sources };
      }
    };

    // Try cached results first unless asked to refresh. If none of
    // them work, ask the inboxes again.
    const cached = tryCachedInbox ? await search(false) : undefined;
    let found = cached ?? (await search(true));

    try {
      // We may have already gotten a 404 while reading an announcement.
      // Forget all missing keys together once the other reads have finished.
      if (missingKeys.size) await this.objectStorageKeys.forget(url, missingKeys);

      // A deletion can invalidate a cached result. Only a reader needs
      // to decide whether to show the object. A deletion hint can't
      // change which keys the author wants to delete.
      if (operation === "get" && (hasInboxHint || missingKeys.size > 0)) {
        // Two reads of the same key can finish in either order.
        // A 404 rules out that key even if the other read succeeded.
        const confirmedInBucket = found?.sources.some(
          ({ refreshed, storageKey }) => refreshed && !missingKeys.has(storageKey),
        );
        if (!confirmedInBucket) {
          const deletion = await this.resolveDeletion(url, session);
          if (deletion?.confirmed) found = undefined;
        }
      }
    } catch (cause) {
      error ??= cause instanceof Error ? cause : new Error(String(cause));
    }

    // Get needs one valid copy. Delete must be sure we checked every key.
    // An unavailable bucket could hide a valid copy. Stop before
    // deleting anything so we can try the whole operation again.
    if (error && (!found || operation === "delete")) throw error;
    return found;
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
    const inboxes = this.inboxesFor(session, this.decodeObjectUrl(url).actor);

    // See if the post is in our outbox. If it is, we can use it directly,
    // otherwise we need to look it up in the inboxes with lookupRecord
    const pending =
      requestedKind === "object" && (await this.outbox.changes.get(url, session));
    const found = pending
      ? { object: pending }
      : await this.lookupRecord("get", url, requestedKind, inboxes, options);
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
      data,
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

    // Storage was already deleted. Only the failed hints need another attempt.
    if (deliveryProgress?.retryingSends) {
      await this.announce({ object }, storedSession, deliveryProgress);
      return object;
    }

    // 1. Find the storage keys in our own inbox. During a rotation,
    // several keys can hold the same object. Verify each announcement
    // before deleting anything since anyone can send us a key.
    const lookup = await this.lookupRecord(
      "delete",
      objectUrl,
      kind,
      this.inboxesFor(session, author),
      { session },
    );

    // We can finish a queued deletion after losing the bucket's reply.
    // We still have the object needed to send its deletion hint.
    if (!lookup && !deliveryProgress)
      throw new GraffitiErrorNotFound("Object not found");

    const sources = lookup?.sources ?? [];
    const storageKeys = new Set(sources.map(({ storageKey }) => storageKey));

    // 2. Delete every verified copy. The author may have moved buckets
    // since login, so check that our credentials are for the same bucket.
    const { serviceEndpoint, token } = storedSession.storageBucket;
    if ((await this.bucketFor(session.actor)) !== serviceEndpoint)
      throw new GraffitiErrorForbidden(
        "Your storage bucket has changed. Log in again to delete this object.",
      );

    // A cancelled upload may never have reached our inbox. We chose its
    // key ourselves and deleting it is safe even if the upload never arrived.
    if (data) storageKeys.add(data.storageReference.key);

    const cached = await this.objectStorageKeys.lookup(objectUrl);
    const keysToForget = new Set<string>();
    try {
      for (const key of storageKeys) {
        await this.buckets.delete(serviceEndpoint, key, token);
        keysToForget.add(key);
      }
      // Once all deletes succeed, also forget any old keys the inbox no
      // longer advertises.
      if (storageKeys.size) {
        for (const key of cached.keys ?? []) keysToForget.add(key);
      }
    } finally {
      // If interrupted, forget only the keys we managed to delete.
      if (keysToForget.size)
        await this.objectStorageKeys.forget(objectUrl, keysToForget);
    }

    // 3. Only public posts went to shared inboxes. Find the announcements
    // for the deleted storage keys and release their pins in the background
    // so a slow inbox can't delay the deletion announcement.
    if (storageKeys.size && !object.allowed) {
      storedSession.sharedInboxes.forEach(async (inbox) => {
        try {
          const announcements = this.announcementsForUrl(inbox, objectUrl);
          for await (const announcement of announcements) {
            // Leave deletion hints and uploads under other keys alone.
            if (!announcement.storageReference) continue;
            if (!storageKeys.has(announcement.storageReference.key)) continue;
            await this.inboxes.unpin(
              inbox.serviceEndpoint,
              announcement.messageId,
              inbox.token,
            );
          }
        } catch (error) {
          console.warn("Could not find shared announcements:", error);
        }
      });
    }

    if (lookup)
      await this.unpinPersonalMessages(session, lookup.inbox.serviceEndpoint, sources);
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

  /**
   * Look up a post we saw earlier. Use the same inbox and make sure the
   * message still points to the object we were trying to read.
   */
  private async getSavedAnnouncement(
    { serviceEndpoint, token }: InboxAccess,
    messageId: string,
    url: string,
  ) {
    const message = await this.inboxes.getMessage(serviceEndpoint, messageId, {
      token,
    });
    if (!message) return;
    const decoded = this.decodeAnnouncement(message);
    if (
      message.messageId !== messageId ||
      decoded.objectUrl !== url ||
      !decoded.storageReference
    )
      throw new InvalidAnnouncement("Saved announcement changed");
    return decoded;
  }

  /**
   * Reconstruct the original object for a tombstone. The app needs to know
   * which result to remove, and a deletion hint only gives us the URL.
   *
   * @returns The verified object, or undefined for a different kind or size.
   *   The caller applies the same visibility rules as for new announcements.
   * @throws {@link GraffitiErrorCursorExpired} if we lost the announcement
   *   or stored bytes needed to reconstruct the object.
   */
  private async reconstructDeletedObject(
    { recipient, channels, maxSize }: AnnouncementQuery,
    url: string,
    messageReference: ObjectMessage | undefined,
    inboxes: InboxAccess[],
  ) {
    // We know the object was deleted. If the saved message is gone,
    // the caller must rebuild the results from a fresh discovery.
    const inbox = inboxes.find(
      ({ serviceEndpoint }) => serviceEndpoint === messageReference?.endpoint,
    );
    if (!messageReference || !inbox)
      throw new GraffitiErrorCursorExpired("Missing original message");
    const decoded = await this.getSavedAnnouncement(
      inbox,
      messageReference.messageId,
      url,
    ).catch((error) => {
      if (!(error instanceof InvalidAnnouncement)) throw error;
    });
    if (!decoded) throw new GraffitiErrorCursorExpired("Missing original message");

    // The bucket may still have the original bytes cached. Verify them
    // as usual, but don't restore the deleted key to ObjectStorageKeys.
    try {
      const { key, size } = decoded.storageReference;
      if (decoded.kind === "media" || size > maxRecordBytes(maxSize)) return;
      checkTicketRecipient(decoded, recipient);
      const bucket = await this.bucketFor(decoded.actor);
      const bytes = await this.buckets.get(bucket, key, {
        maxBytes: size,
        refresh: false,
      });
      return await this.verifyAnnouncement(decoded, bytes, recipient, channels);
    } catch {
      throw new GraffitiErrorCursorExpired(
        "Missing announcement or value of deleted object",
      );
    }
  }

  /**
   * Search the shared inboxes and, if signed in, our personal inbox.
   * Yield post announcements, deletion hints and inbox errors as they arrive.
   * Include any retries that are due. For a post we saved its URL and
   * message ID. For a deletion hint we only need the URL.
   */
  private async *announcementsForChannels(
    cursor: DiscoveryCursor<JSONSchema>,
    inboxes: InboxAccess[],
    { session, refresh = true }: GraffitiReadOptions,
  ): AsyncGenerator<
    | {
        inbox: InboxAccess;
        post: DecodedAnnouncement | { objectUrl: string; messageId: string };
      }
    | { url: string; origin: string }
    | GraffitiObjectStreamError
  > {
    const { channels, schema } = cursor;

    // The channels and allowed list in an inbox index can be broader
    // than the masked channels and allowed lists a reader will eventually
    // receive. Certain schemas like { properties: { channels: { maxItems: 1 } } }
    // might reject the index, but match the masked object. Therefore,
    // send only the parts of the schema the inbox can safely filter on.
    // The full schema is checked later on.
    const inboxSchema = transformSchema(schema).schema;

    const protocol = this;
    async function* readInbox(inbox: InboxAccess) {
      const { serviceEndpoint, personalActor, token } = inbox;
      // Filter by channels/schema unless we have a cursor for this inbox
      const saved = cursor.cursors[serviceEndpoint];
      const filter =
        saved !== undefined ? { cursor: saved } : { channels, schema: inboxSchema };

      // If it's our personal inbox, mask the channels we're searching with,
      // just like we did with announce
      if (personalActor && filter.channels)
        filter.channels = await protocol.maskPersonalChannels(personalActor, channels);

      // Query the actual inbox and read its announcement messages
      const arrivals = protocol.inboxes.query(serviceEndpoint, filter, {
        token,
        refresh,
      });
      for await (const message of cursor.messages(serviceEndpoint, arrivals)) {
        // Let readPost retrieve the message alongside the other reads.
        // Waiting for it here would hold up the rest of this inbox.
        if ("retry" in message) {
          yield { inbox, post: message.retry };
          continue;
        }
        try {
          const announcement = protocol.decodeAnnouncement(message);
          if (announcement.storageReference) yield { inbox, post: announcement };
          else yield { origin: serviceEndpoint, url: announcement.objectUrl };
        } catch (error) {
          if (!(error instanceof InvalidAnnouncement)) throw error;
          yield { origin: serviceEndpoint, error };
        }
      }
    }

    yield* cursor.deletionRetries.due.values();

    // Start each search independently. A slow personal inbox shouldn't
    // hold up matches from shared inboxes.
    yield* mergeInboxStreams(
      inboxes.map((inbox) => ({
        origin: inbox.serviceEndpoint,
        messages: readInbox(inbox),
      })),
      (error) => this.sessions.forgetIfUnauthorized(error, session),
    );
  }

  /**
   * Read announcements from each inbox concurrently and yield matching
   * objects, tombstones and errors as they are ready.
   */
  private async *discoverFromInboxes<Schema extends JSONSchema>(
    cursor: DiscoveryCursor<Schema>,
    inboxes: InboxAccess[],
    options: GraffitiReadOptions,
  ) {
    const { session, maxSize = DEFAULT_DISCOVER_MAX_SIZE } = options;
    const { channels, schema, deletionRetries } = cursor;
    const recipient = session?.actor ?? null;
    const query = { recipient, maxSize, channels };
    const matchesSchema = await compileGraffitiObjectSchema<Schema>(schema);
    const announcements = this.announcementsForChannels(cursor, inboxes, options);

    // Apply the same visibility rules to objects and tombstones.
    const requestedChannels = new Set(channels);
    const visibleToReader = async (object: GraffitiObjectBase) => {
      if (!isActorAllowedGraffitiObject(object, session)) return;
      if (!object.channels.some((channel) => requestedChannels.has(channel))) return;
      const visible = maskGraffitiObject(object, channels, recipient);
      if (await fitsMaxSize(visible, maxSize)) return visible;
    };

    // Return matches as they arrive, once per URL until the state changes.
    // During key rotation, another announcement may reveal that the object
    // still exists under a different storage key, even after a tombstone.
    const reported = new Map<string, "live" | "deleted">();

    const reportError = (origin: string, cause: unknown) => {
      this.sessions.forgetIfUnauthorized(cause, session);
      return {
        error: cause instanceof Error ? cause : new Error(String(cause)),
        origin,
      };
    };

    /**
     * Check a deletion hint or missing key. If we confirm the deletion,
     * return a tombstone for the original object if it matches this query.
     * If we can't reconstruct a required tombstone, expire the cursor.
     */
    const tombstoneFor = async (url: string, origin: string, missingKey?: string) => {
      const previous = reported.get(url);
      // A repeated hint can wait for an existing retry. A 404 gives us
      // new evidence about a particular key, so act on it right away.
      if (
        missingKey === undefined &&
        (previous === "deleted" || deletionRetries.pending.has(url))
      )
        return;
      try {
        // A bucket miss matters to everyone who verified that key,
        // even if this reader has nothing to retract.
        if (missingKey !== undefined)
          await this.objectStorageKeys.forget(url, missingKey);

        // A fresh scan can retract only what it returned in this scan.
        const needsTombstone = cursor.isContinuation || previous === "live";
        const deletion = await this.resolveDeletion(url, session);
        if (!deletion || !needsTombstone) return;
        if (!deletion.confirmed)
          throw new GraffitiErrorCursorExpired("Missing storage keys");

        const original = await this.reconstructDeletedObject(
          query,
          url,
          deletion.messageReference,
          inboxes,
        );
        deletionRetries.pending.delete(url);
        const object = original && (await visibleToReader(original));
        if (!object || !matchesSchema(object)) return;
        reported.set(url, "deleted");
        return { object, tombstone: true as const };
      } catch (cause) {
        if (cause instanceof GraffitiErrorCursorExpired) throw cause;
        // To retry a deletion check we only need the URL, since we
        // already remember the storage keys we verified.
        deletionRetries.postpone({ url, origin });
        return reportError(origin, cause);
      }
    };

    /**
     * Return a matching object, a tombstone or an error for this post.
     * Return undefined to skip the message.
     */
    const readPost = async (
      inbox: InboxAccess,
      post: DecodedAnnouncement | { objectUrl: string; messageId: string },
    ) => {
      const { objectUrl: url, messageId } = post;
      const origin = inbox.serviceEndpoint;
      const failedRead = (cause: unknown) => {
        // Invalid messages cannot be repaired by retrying the same read.
        if (!(cause instanceof InvalidAnnouncement))
          cursor.postpone(origin, { id: messageId, url });
        return reportError(origin, cause);
      };

      let announcement: DecodedAnnouncement | undefined;
      try {
        announcement =
          "storageReference" in post
            ? post
            : await this.getSavedAnnouncement(inbox, messageId, url);
      } catch (cause) {
        return failedRead(cause);
      }
      // If we can no longer retrieve the announcement, abandon the retry.
      // This read failed, so there's nothing to retract.
      if (!announcement) return;

      // If the object is our own, but returned by a shared inbox rather
      // than our own personal inbox, skip it. The one in our own inbox
      // will have all of the object's channels.
      const isSharedInbox = inbox.personalActor === undefined;
      if (announcement.actor === recipient && isSharedInbox) return;

      let read: AnnouncementResult;
      try {
        read = await this.resolveAnnouncement(announcement, origin, query);
      } catch (cause) {
        // If we couldn't save the result, we can't rely on retrieving
        // the message by ID. Keep the previous position for this inbox.
        cursor.replay(origin);
        return reportError(origin, cause);
      }
      if (!read) return;
      if ("error" in read) return failedRead(read.error);
      if ("object" in read) {
        const object = await visibleToReader(read.object);
        if (!object) return;
        // Retain each verified personal copy, even if another inbox
        // returned it first or the app's schema filters it out.
        await this.pinPersonalMessages(inbox, [read.source]);
        if (reported.get(url) === "live" || !matchesSchema(object)) return;
        reported.set(url, "live");
        return { object };
      }

      if (read.wasVerified) return tombstoneFor(url, origin, read.missingKey);
      // Another discovery may have already removed the key. We still
      // owe this reader a tombstone, or a signal to restart the search.
      if (cursor.isContinuation) return tombstoneFor(url, origin);
    };

    // Finish each announcement before processing another for the same URL,
    // even if it came from a different inbox. A hint must see the key we just
    // verified. A later post must see if that key was removed before reusing
    // cached bytes. Other URLs and other discoveries can proceed independently.
    const byUrl = new KeyedQueue<string>();
    const results = mapConcurrent(announcements, 128, async (item) => {
      if ("error" in item) return item;
      if ("post" in item) {
        const { inbox, post } = item;
        return byUrl.run(post.objectUrl, () => readPost(inbox, post));
      }

      // One check covers consecutive deletion hints received before it starts.
      return byUrl.run(item.url, () => tombstoneFor(item.url, item.origin), {
        coalesce: true,
      });
    });

    try {
      for await (const result of results) if (result) yield result;
    } finally {
      // If the caller stops reading, don't start any more queued bucket reads.
      byUrl.close();
    }
  }

  /**
   * Start or resume a channel search across the reader's inboxes.
   *
   * @yields Verified objects matching the channels and schema, tombstones
   *   for confirmed deletions, and read errors with their inbox of origin.
   * @returns `{ cursor }` when the stream ends. Pass the cursor to
   *   {@link continueDiscover} to poll for changes.
   * @throws {@link GraffitiErrorCursorExpired} if the cursor is invalid or
   *   a required tombstone cannot be reconstructed.
   * @throws {@link GraffitiErrorForbidden} if the cursor belongs to a different
   *   reader or refers to inboxes the reader no longer uses.
   */
  private async *discoverObjects<Schema extends JSONSchema>(
    query: DiscoveryCursor<Schema> | string,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ): GraffitiObjectStream<Schema> {
    const reads = normalizeGraffitiReadOptions(options);
    const recipient = reads.session?.actor ?? null;
    const cursor =
      typeof query === "string"
        ? DiscoveryCursor.parse<Schema>(query, recipient)
        : query;
    const inboxes = this.inboxesFor(reads.session);
    cursor.validateInboxes(inboxes);

    // Include pending writes and suppress duplicate results as they reach the inboxes.
    const announcements = this.discoverFromInboxes(cursor, inboxes, reads);
    const outbox = yield* this.outbox.changes.merge<Schema>(
      announcements,
      cursor,
      reads,
    );
    return { cursor: cursor.encode(recipient, outbox) };
  }

  discover: Graffiti["discover"] = (channels, schema, options) => {
    // Snapshot even reactive schemas, whose nested proxies cannot be structured-cloned.
    const query = new DiscoveryCursor([...channels], cloneGraffitiData(schema));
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
