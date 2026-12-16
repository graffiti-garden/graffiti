import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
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
import { mapConcurrent } from "../0-shared/map-concurrent.js";
import { equalBytes } from "../0-shared/equal-bytes.js";
import { transformSchema } from "../0-shared/schema.js";
import * as Encodings from "../3-encodings/index.js";
import {
  StringEncoder,
  StorageRecordEncoder,
  ObjectUrlEncoder,
  InboxPayloadEncoder,
} from "../3-encodings/src/index.js";
import { encodingMethods, primitiveMethods } from "./src/methods.js";
import { Handles } from "./src/accounts/handles.js";
import type { StoredSession } from "./src/accounts/sessions/session-store.js";
import { Sessions } from "./src/accounts/sessions/index.js";
import { Login } from "./src/accounts/login/index.js";
import {
  extractPersonalInboxFromDID,
  extractStorageBucketFromDID,
} from "./src/accounts/endpoints.js";
import {
  type PreparedPost,
  type StoredRecord,
  type DecodedAnnouncement,
  postFields,
  objectFromDecodedAnnouncement,
  pairTicketsWithAttestations,
} from "./src/records/index.js";
import {
  AnnouncementCache,
  InvalidAnnouncement,
  handleReadFailure,
  findCachedAnnouncement,
  type AnnouncementQuery,
  DeletionChecks,
  type DeletionHint,
  type DeletionEvidence,
  type InboxAccess,
  DiscoveryCursor,
  mergeInboxStreams,
} from "./src/announcements/index.js";
import { Media } from "./src/media.js";

// TODO: can this go somewhere else?
// maxSize applies to the reader's view after masking. The bucket stores the
// same value with bounded metadata, so we can limit the download up front.
function recordSizeLimit({ maxSize = Infinity }: GraffitiReadOptions) {
  return maxSize + Encodings.MAX_STORAGE_OVERHEAD;
}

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
  readonly accountProviders: Services.AccountProviders;
  readonly authorizationIssuers: Services.AuthorizationIssuers;
  readonly dids: Services.DecentralizedIdentifiers;
  readonly buckets: Services.StorageBuckets;
  readonly inboxes: Services.Inboxes;
  readonly stringEncoder: Encodings.StringEncoder;
  readonly storageRecordEncoder: Encodings.StorageRecordEncoder;
  readonly objectUrlEncoder: Encodings.ObjectUrlEncoder;
  readonly inboxPayloadEncoder: Encodings.InboxPayloadEncoder;
  readonly sessions: Sessions;
  readonly handles: Handles;
  readonly loginUI: Login;
  readonly cache: AnnouncementCache;
  readonly contentAddresses: Primitives.ContentAddresses;
  readonly allowedAttestations: Primitives.AllowedAttestations;
  private readonly defaultInboxEndpoints: string[];
  readonly channelAttestations: Primitives.ChannelAttestations;
  private readonly personalChannelMasks: Primitives.PersonalChannelMasks;
  private readonly media: Media;
  private sampleContentAddress?: Promise<string>;

  constructor(options?: GraffitiDecentralizedOptions) {
    this.defaultInboxEndpoints = options?.defaultInboxEndpoints ?? [
      "https://graffiti.actor/i/shared",
    ];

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
    this.dids = new DecentralizedIdentifiers();
    // Storage buckets are key-value stores. They are used to store Graffiti objects.
    // Someone can verify that an actor produced an object by checking if the object
    // is in the storage bucket pointed to by the actor's DID document. Deleting
    // the bytes ends that proof. Inboxes and readers may still retain copies.
    this.buckets = new StorageBuckets();
    // Inboxes are used to announce objects or to others or hints about their deletion.
    // Each actor has a personal inbox where they are notified about private objects
    // with allowed lists. An actor must also announce to and query one or more shared
    // inboxes to advertise and discover public objects.
    this.inboxes = new Inboxes();
    // An authorization issuer establishes credentials to inboxes and/or buckets
    // via a login flow.
    this.authorizationIssuers = new AuthorizationIssuers();
    // An account provider streamlines the process of creating a cohesive
    // account from its many component services
    this.accountProviders = new AccountProviders();
    // ── END    Services ──────────────────────────────────────────────

    // ── BEGIN  Primitives ────────────────────────────────────────────
    // These are the cryptographic operations that we use to glue these
    // services together without leaking auxiliary information.
    // Each requires specifying a method type. Additional methods
    // may be introduced in the future for each primitive to account for
    // new cryptographic threats, like quantum computers.
    //
    // A content address lets a reader check that the bucket bytes match an object URL.
    this.contentAddresses = new ContentAddresses();
    // Attestations prove someone's knowledge of a channel or someone's
    // presence on an allowed list without revealing channels or
    // allowed lists to others
    this.channelAttestations = new ChannelAttestations();
    this.allowedAttestations = new AllowedAttestations();
    // A sender and recipient can derive the same personal inbox lookup key
    // from the channel name and the recipient's actor ID.
    this.personalChannelMasks = new PersonalChannelMasks();
    // ── END    Primitives ────────────────────────────────────────────

    // ── BEGIN  Encoders ──────────────────────────────────────────────
    // These convert data used within the protocol to and from standardized
    // encoded representations. Strings, records and inbox payloads identify
    // their encoding method. An object URL carries the encoded content address.
    //
    // A string encoder converts bytes to a string
    this.stringEncoder = new StringEncoder();
    // A storage record holds the object's value and attestations in its author's bucket.
    this.storageRecordEncoder = new StorageRecordEncoder();
    // An object URL combines the author's actor with the object's content address.
    this.objectUrlEncoder = new ObjectUrlEncoder();
    // An inbox payload points readers to a stored record or announces a possible deletion.
    this.inboxPayloadEncoder = new InboxPayloadEncoder();
    // ── END    Encoders ──────────────────────────────────────────────

    // ── BEGIN  Accounts modules ──────────────────────────────────────
    //
    // The handles module links human readable account identifiers (handles)
    // to their underlying static but not human readable DIDs (actors)
    this.handles = new Handles({ dids: this.dids });
    // The session module procures and packages up the authentication
    // tokens to each of a user's session into a session object. The
    // module also persists this session object across reloads.
    // Login currently requires a bucket, a personal inbox and at least
    // one shared inbox. Several services can share an authorization issuer.
    this.sessions = new Sessions({
      dids: this.dids,
      storageBuckets: this.buckets,
      inboxes: this.inboxes,
      accountProviders: this.accountProviders,
      authorizationIssuers: this.authorizationIssuers,
    });
    if (options?.replaceInitialLoginHistoryEntry)
      this.sessions.initialAuthorizationNavigation = "replace";
    // The login module presents the login and account creation UI over the sessions module
    this.loginUI = new Login(
      this.sessions,
      this.handles,
      options?.defaultAccountProviderEndpoint ?? "https://graffiti.actor",
    );
    // ── END    Accounts modules ──────────────────────────────────────

    // ── BEGIN  Client state ------------------------------------------
    // Remember which announcements we verified and which we published.
    this.cache = new AnnouncementCache();
    // ── END    Client state ------------------------------------------

    // ── BEGIN  Media (to be deprecated) -─────────────────────────────
    // Media stores file bytes separately and publishes a record for the descriptor.
    this.media = new Media(this);
    // ── END    Media ─────────────────────────────────────────────────
  }

  // ── BEGIN  Finding services ────────────────────────────────────────────────
  // These are some helpers to resolve service endpoints for the logged-in
  // actor and other actors.

  /** Find which inboxes we will use to query and publish */
  private inboxesFor(session?: GraffitiSession | null, author?: string): InboxAccess[] {
    // Guests read from the default shared inboxes
    if (!session)
      return this.defaultInboxEndpoints.map((serviceEndpoint) => ({ serviceEndpoint }));
    // Logged-in readers use inboxes in their session
    const { personalInbox, sharedInboxes } = this.sessions.resolveSession(session);
    const personal = { ...personalInbox, personalActor: session.actor };
    return author === session.actor ? [personal] : [personal, ...sharedInboxes];
  }

  /** Get an actor's bucket, which establishes authorship */
  async bucketFor(actor: string) {
    // A failed DID lookup tells us nothing about the contents of the bucket.
    let document;
    try {
      document = await this.dids.resolve(actor);
    } catch (cause) {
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

  // ── BEGIN  Preparing to post ───────────────────────────────────────────────

  /** A content address immutably links an objects URL to the bytes that go in a bucket */
  private async encodeContentAddress(bytes: Uint8Array) {
    const address = await this.contentAddresses.register(
      primitiveMethods.contentAddress,
      bytes,
    );
    return this.stringEncoder.encode(encodingMethods.string, address);
  }

  /** Create attestations and encode an object to be put in a storage bucket */
  async prepareForStorage<Schema extends JSONSchema>(
    draft: GraffitiPostObject<Schema>,
    actor: string,
    kind?: Encodings.RecordKind,
  ): Promise<PreparedPost<Schema>> {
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
    const objectBytes = await this.storageRecordEncoder.encode(
      encodingMethods.storageRecord,
      record,
    );

    // Derive the content address associated with the record
    const contentAddress = await this.encodeContentAddress(objectBytes);
    // And use it to compute the object's URL
    const url = this.objectUrlEncoder.encode(actor, contentAddress);

    return {
      object: { ...object, actor, url } as GraffitiObject<Schema>,
      objectBytes,
      ...(allowedTickets ? { allowedTickets } : {}),
    };
  }

  /**
   * Compute the final URL and attestations without publishing anything.
   * This is exposed for local-first posting (see outbox package)
   */
  preparePost = <Schema extends JSONSchema>(
    draft: GraffitiPostObject<Schema>,
    session: GraffitiSession,
  ) =>
    this.sessions.withSessionErrors(session, async () => {
      this.sessions.resolveSession(session);
      return this.prepareForStorage<Schema>(draft, session.actor, "object");
    });
  // ── END    Preparing to post ───────────────────────────────────────────────

  // ── BEGIN  Publication ─────────────────────────────────────────────────────
  /**
   * Inboxes index messages by objects. To enable migration, personal inboxes
   * reveal an object's channel on export because this information
   * is not recoverable from the channel attestation in its storage record.
   * Channels going to a personal inbox are therefore transformed
   * so that they can be searched over but not recovered. The mask is recipient
   * specific to avoid unnecessary between-recipient channel correlation.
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

  /**
   * Send an announcement to an inbox,
   * disclosing only the fields intended for this inbox.
   */
  private async sendToInbox(
    object: GraffitiObjectBase,
    endpoint: string,
    audience:
      | { role: "shared" | "author" }
      | { role: "recipient"; actor: string; index: number },
    stored?: StoredRecord,
  ) {
    const index = { ...object };

    // The announcement payload at least includes the object's URL
    // That is all that is needed for a deletion hint, but
    // announcing live objects requires more metadata
    const payload: Encodings.InboxPayload = { objectUrl: object.url };
    if (stored) {
      // Embed the object's storage bucket key (different than URL, see below)
      // and its size, to fail fast if it exceeds an allowable size
      const { storageBucketKey, size, kind } = stored;
      payload.record = { storageBucketKey, size, kind };
      if (object.allowed === null) payload.record.allowed = null;
    }

    // Mask the channels and send tickets if the announcement is to a personal inbox
    switch (audience.role) {
      case "shared":
        if (Array.isArray(object.allowed))
          throw new Error("Cannot announce a private object to a shared inbox");
        break;

      case "author": {
        index.channels = await this.maskPersonalChannels(object.actor, object.channels);
        if (!payload.record) break;

        // Only the author is sent the actual channel names.
        // Others can only check that a channel they already
        // know matches an attestation
        if (object.channels.length) payload.record.channels = object.channels;

        // The author keeps every ticket in the order of the stored attestations.
        // They can use this to ensure the validity of their allowed attestations
        // in storage
        if (Array.isArray(object.allowed)) {
          const tickets = stored?.allowedTickets;
          if (tickets?.length !== object.allowed.length)
            throw new Error("Expected one ticket per allowed actor");
          payload.record.allowed = object.allowed.map((actor, i) => ({
            actor,
            ticket: tickets[i],
          }));
        }
        break;
      }

      case "recipient": {
        const { actor, index: ticketIndex } = audience;
        index.channels = await this.maskPersonalChannels(actor, object.channels);
        index.allowed = [actor];
        if (!payload.record) break;

        // A recipient gets just their ticket and its position in that same order.
        const ticket = stored?.allowedTickets?.[ticketIndex];
        if (!ticket) throw new Error("Missing ticket for recipient");
        payload.record.allowed = { actor, ticket, index: ticketIndex };
        break;
      }
    }

    // Encode the payload to be sent as an opaque blob of bytes
    const bytes = this.inboxPayloadEncoder.encode(
      encodingMethods.inboxPayload,
      payload,
    );

    // Send it to the inbox
    return this.inboxes.send(endpoint, index, bytes);
  }

  /** Announce an object's creation or deletion to multiple inboxes. */
  private async announce(
    object: GraffitiObjectBase,
    { personalInbox, sharedInboxes }: StoredSession,
    stored?: StoredRecord,
  ) {
    // Keep the IDs of the copies we publish to our own inboxes. // TODO: our clarification
    const sent: { inbox: typeof personalInbox; messageId: string }[] = [];

    // TODO: difference between send and sendToInbox below
    // Rename this to be more specific as to why we're not using it for
    // sending to other peopl's personal inboxes
    const send = async (inbox: typeof personalInbox, role: "author" | "shared") => {
      try {
        const messageId = await this.sendToInbox(
          object,
          inbox.serviceEndpoint,
          { role },
          stored,
        );
        if (stored) sent.push({ inbox, messageId });
      } catch (error) {
        // Only throw on post which triggers a rollback
        // For deletion, an announcement is only a hint.
        if (stored) throw error;
        console.error(
          "Error sending deletion hint to inbox:",
          inbox.serviceEndpoint,
          error,
        );
      }
    };

    // Save the key in our own inbox before giving it to anyone else. If
    // publication is interrupted, we can still find the key to delete it.
    await send(personalInbox, "author");

    if (object.allowed) {
      // Each recipient's personal inbox is independent
      await Promise.all(
        object.allowed.map(async (recipient, index) => {
          // We already sent our own copy. Don't send another one.
          if (recipient === object.actor) return;
          try {
            const endpoint = await this.personalInboxFor(recipient);
            await this.sendToInbox(
              object,
              endpoint,
              { role: "recipient", actor: recipient, index },
              stored,
            );
          } catch (error) {
            console.error("Error sending to recipient:", recipient, error);
          }
        }),
      );
    } else {
      // Publish to every shared inbox for redundancy. One successful send
      // is enough. Deletion hints are best effort even if all inboxes fail.
      const results = await Promise.allSettled(
        sharedInboxes.map((inbox) => send(inbox, "shared")),
      );
      if (stored && !results.some((result) => result.status === "fulfilled")) {
        const failed = results.find((result) => result.status === "rejected");
        throw failed?.reason ?? new Error("No shared inbox available");
      }
    }

    // After publication succeeds, keep the copies we sent to our own inboxes.
    // The inbox service applies pins in the background. Deletion hints can expire.
    await Promise.all(
      sent.map(async ({ inbox: { serviceEndpoint, token }, messageId }) => {
        await this.inboxes.pin(serviceEndpoint, messageId, token);
        await this.cache.rememberPublished(
          object.url,
          object.actor,
          serviceEndpoint,
          messageId,
        );
      }),
    );
  }

  /** Store an object in a bucket and then announce it. */
  async storeAndAnnounce(
    prepared: PreparedPost,
    session: GraffitiSession,
    kind: Encodings.RecordKind,
  ) {
    const { serviceEndpoint, token } =
      this.sessions.resolveSession(session).storageBucket;
    const { object, objectBytes, allowedTickets } = prepared;

    // Make sure we are still posting from the same account (in case there
    // is a gap between preparePost and postPrepared)
    if (
      object.actor !== session.actor ||
      this.objectUrlEncoder.decode(object.url).actor !== session.actor
    ) {
      throw new GraffitiErrorForbidden("Cannot publish another actor's object");
    }

    // The random storage key is distinct from the public content address. Knowing a
    // private object's URL is insufficient to fetch it. Its key can also be rotated.
    const storageBucketKey = await this.stringEncoder.encode(
      encodingMethods.string,
      randomBytes(32),
    );

    try {
      // Put the object bytes in storage
      await this.buckets.put(serviceEndpoint, storageBucketKey, objectBytes, token);
      const author = this.sessions.resolveSession(session);

      // Announce it to the inboxes
      await this.announce(object, author, {
        storageBucketKey,
        size: objectBytes.byteLength,
        kind,
        allowedTickets,
      });
    } catch (error) {
      // Rollback on failure
      // Even a failed upload may have reached the bucket before the response was lost.
      try {
        await this.buckets.delete(serviceEndpoint, storageBucketKey, token);
        // TODO: is this the opposite of rememberPublished above? Can there be symmetry?
        await this.cache.forgetProvisionalKey(object.url, storageBucketKey);
      } catch (rollbackError) {
        console.error("Could not roll back stored object:", rollbackError);
      }
      throw error;
    }
  }

  /**
   * The outbox saves and replays the result of preparePost unchanged.
   * Each attempt gets its own key so best-effort rollback cannot erase
   * an earlier publication whose success the outbox failed to record.
   */
  postPrepared = (prepared: PreparedPost, session: GraffitiSession) =>
    this.sessions.withSessionErrors(session, () =>
      this.storeAndAnnounce(prepared, session, "object"),
    );

  post = async <Schema extends JSONSchema>(
    draft: GraffitiPostObject<Schema>,
    session: GraffitiSession,
  ) => {
    // For regular post simply prepare and immediately post
    const prepared = await this.preparePost<Schema>(draft, session);
    await this.postPrepared(prepared, session);
    return prepared.object;
  };

  sizeOf: Graffiti["sizeOf"] = async (object, session) => {
    if (isPostedObject(object)) return objectSize(object);

    // If the object hasn't been posted yet, upper bound its size

    // If there is no actor, we can't upper bound
    // (currently no limit on the size of actors)
    if (!session) return Infinity;

    // But otherwise, generate a fake URL
    const { actor } = session;
    this.sampleContentAddress ??= this.encodeContentAddress(new Uint8Array());
    return objectSize({
      ...postFields(object),
      actor,
      url: this.objectUrlEncoder.encode(actor, await this.sampleContentAddress),
    });
  };

  // Writes already reach the storage service before resolving.
  flush: Graffiti["flush"] = async () => {};
  // ── END    Publication ─────────────────────────────────────────────────────

  // ── BEGIN  Reading from inboxes ---─────────────────────────────────────────

  private decodeAnnouncementPayload(bytes: Uint8Array) {
    try {
      const { objectUrl, record } = this.inboxPayloadEncoder.decode(bytes);
      // If there is no record, this is just a deletion hint
      if (!record) return { objectUrl, record };
      // Otherwise, also decode the URL into its components,
      // which we need to process regular announcements
      const address = this.objectUrlEncoder.decode(objectUrl);
      return { objectUrl, record, ...address };
    } catch (cause) {
      throw new InvalidAnnouncement("Invalid inbox message metadata", { cause });
    }
  }

  /** Anyone can announce to an inbox, so verify that it is authentic */
  async verifyAnnouncement(
    /** Decoded announcement from {@link decodeAnnouncementPayload} */
    decoded: DecodedAnnouncement,
    /** The actor reading the announcement, if signed in. */
    recipient: string | null,
    /** Reuse a prior download only when this reader verified the announcement. */
    { refresh = true } = {},
  ) {
    const { actor: author, contentAddress, record } = decoded;

    // A malformed address will never verify, even if storage comes back online.
    let expectedContentAddress: Uint8Array;
    let contentAddressMethod: string;
    try {
      expectedContentAddress = await this.stringEncoder.decode(contentAddress);
      contentAddressMethod =
        await this.contentAddresses.getMethod(expectedContentAddress);
    } catch (cause) {
      throw new InvalidAnnouncement("Invalid content address", { cause });
    }

    // Get the author's bucket
    const bucket = await this.bucketFor(author);
    // Fetch the announced object from the author's bucket
    // The existence and contents of the object in the bucket
    // asserts an object's validity - no signing keys or anything
    const objectBytes = await this.buckets.get(bucket, record.storageBucketKey, {
      maxBytes: record.size,
      refresh,
    });

    // Keep DID and bucket errors separate from invalid announcements.
    try {
      const { allowed } = record;
      // Later reads, including tombstones, can rely on the size in this receipt.
      if (objectBytes.byteLength !== record.size)
        throw new Error("Announced size does not match the stored record");

      // If the record contains just one allowed ticket, it is
      // intended to be sent to a particular recipient.
      // null/undefined allowed would mean its public and an
      // array of tickets would mean its the author's bookkeeping
      const hasSingleTicket = allowed != null && !Array.isArray(allowed);
      if (hasSingleTicket && !recipient)
        throw new GraffitiErrorForbidden(
          "Recipient is required when allowed ticket is present",
        );

      // Make sure the object content address matches the object content
      const computedContentAddress = await this.contentAddresses.register(
        contentAddressMethod,
        objectBytes,
      );
      if (!equalBytes(computedContentAddress, expectedContentAddress))
        throw new Error("Content address is invalid");

      // Decode the stored record only after verifying its address.
      const storedRecord = this.storageRecordEncoder.decode(objectBytes);
      // The announcement and stored record must agree on the kind.
      if (storedRecord.kind !== record.kind)
        throw new Error("Record kind does not match storage value");

      const { value, channelAttestation, allowedAttestations } = storedRecord;

      // Repack up the object from its decoding
      const object = objectFromDecodedAnnouncement(decoded, value);

      // Make sure the claimed channels match the attestations
      const channelMatch = await this.channelAttestations.match(
        channelAttestation,
        author,
        object.channels,
      );
      const attestedChannels = new Set(channelMatch.channels);
      if (!object.channels.every((channel) => attestedChannels.has(channel))) {
        throw new Error("Claimed channels do not match the attestation");
      }

      // Match attestations, actors, and tickets depending on how they were packed
      const pairs = pairTicketsWithAttestations(
        allowed,
        allowedAttestations,
        recipient,
      );
      for (const { attestation, actor: allowedActor, ticket } of pairs) {
        // For each, ensure that the attestation is valid
        if (
          !(await this.allowedAttestations.validate(attestation, allowedActor, ticket))
        )
          throw new Error("Invalid allowed attestation for recipient");
      }

      if (recipient === author && (!channelMatch.complete || hasSingleTicket))
        throw new Error("The author's copy must include all channels and recipients");

      return { object, channelAttestation };
    } catch (cause) {
      throw new InvalidAnnouncement("Invalid inbox object", { cause });
    }
  }

  /**
   * Read one inbox message in the context of a query. If it matches,
   * return the verified object and its storage key. Otherwise, skip it
   * unless we learned something about a possible deletion.
   *
   * We save the verification result here. The caller decides whether
   * the object was deleted after reading the other copies.
   *
   * An {@link InvalidAnnouncement} disqualifies this message.
   * Discovery can retry temporary failures on a later poll.
   */
  private async readAnnouncement<T extends GraffitiObjectBase>(
    query: AnnouncementQuery<T>,
    serviceEndpoint: string,
    { messageId, payload }: Services.InboxMessage,
    decoded: ReturnType<typeof this.decodeAnnouncementPayload>,
  ) {
    const { recipient, target } = query;
    const { objectUrl: url, record } = decoded;

    // Only get and delete target a single URL.
    const isUrlLookup = "url" in target;
    if (isUrlLookup && url !== target.url) return;

    // If there is no record, the announcement is a deletion hint.
    const notice: { deletionHint: DeletionHint } = {
      deletionHint: { url, origin: serviceEndpoint },
    };
    if (!record) return notice;
    if (record.size > recordSizeLimit(query)) return;

    // A URL can appear in several inboxes. Track each copy per recipient.
    const { storageBucketKey, kind } = record;
    const copy = {
      scope: recipient,
      inbox: serviceEndpoint,
      id: messageId,
      payload,
      storageKey: storageBucketKey,
    };

    // Refreshing a URL rechecks storage. Refreshing discovery checks for new
    // messages and can reuse prior downloads for verified copies.
    const entry = await this.cache.open(url, copy, {
      refresh: isUrlLookup && query.refresh,
    });
    if (!entry) return;
    if ("deleted" in entry)
      return {
        deletionHint: { url, origin: serviceEndpoint, replayedKey: storageBucketKey },
      };

    const { canUseCachedBytes, wasVerified } = entry;
    let verifiedRecord: Awaited<ReturnType<Protocol["verifyAnnouncement"]>>;
    try {
      verifiedRecord = await this.verifyAnnouncement(decoded, recipient, {
        refresh: !canUseCachedBytes,
      });
    } catch (cause) {
      return handleReadFailure(cause, entry, isUrlLookup);
    }

    if (!canUseCachedBytes) {
      // Another read may have confirmed a deletion while we fetched the bytes.
      const status = await entry.save("verified");
      if (status === "deleted") return notice;
      if (status !== "verified") return;
    }

    // A verified key still counts even if this query filters out the object.
    // Cached bytes alone cannot tell us whether the key still exists.
    const recheckedKey =
      wasVerified && !canUseCachedBytes ? { url, key: storageBucketKey } : undefined;

    // Discovery only returns objects. A URL can also refer to a media descriptor.
    const requestedKind = isUrlLookup ? target.kind : "object";
    // Always apply the current query's visibility rules, even on a cache hit.
    const { object, channelAttestation } = verifiedRecord;
    const selected =
      !kind || kind === requestedKind
        ? await query.select(object, channelAttestation)
        : undefined;
    if (!selected && !recheckedKey) return;
    return { object: selected, storageBucketKey, recheckedKey };
  }

  /**
   * Read a cached announcement or query the inbox. Yield matches as soon as
   * they verify, along with any errors and evidence for deletion checks.
   */
  protected async *readInbox<T extends GraffitiObjectBase>(
    query: AnnouncementQuery<T>,
    inbox: InboxAccess,
    {
      cursor,
      cached,
    }: {
      cursor?: DiscoveryCursor<JSONSchema>;
      cached?: Services.InboxMessage;
    } = {},
  ): AsyncGenerator<
    | {
        object: T;
        storageBucketKey: string;
        message: Omit<Services.InboxMessage, "payload">;
      }
    | { deletionHint: DeletionHint }
    | { recheckedKey: { url: string; key: string } }
    | { error: Error },
    void
  > {
    const { serviceEndpoint, token } = inbox;
    const { recipient, target } = query;
    const isUrlLookup = "url" in target;
    const progress = cursor?.beginInbox(serviceEndpoint);

    // For a URL we need every candidate, including deletion hints.
    const filter = isUrlLookup ? { url: target.url, schema: {} } : { ...target };
    const arrivals = cached
      ? [cached]
      : this.inboxes.query(serviceEndpoint, filter, {
          token,
          refresh: isUrlLookup || query.refresh !== false,
        });

    // A slow retry must not hold up new arrivals.
    let nextCursor: string | undefined;
    async function* messages() {
      if (progress) yield* progress.due;
      nextCursor = (yield* arrivals)?.cursor;
    }

    const announcements = mapConcurrent(messages(), 128, async (item) => {
      query.signal?.throwIfAborted();
      // The inbox only sends new arrivals. Retries use the payload we
      // saved for this reader when the bucket was unavailable.
      const retry = !("messageId" in item);
      const messageId = retry ? item.id : item.messageId;
      const message = { messageId, pinnedByMe: retry ? undefined : item.pinnedByMe };
      const payload = retry
        ? await this.cache.payload(item.url, {
            scope: recipient,
            inbox: serviceEndpoint,
            id: messageId,
          })
        : item.payload;
      if (!payload)
        throw new GraffitiErrorCursorExpired("Pending announcement was evicted");

      let decoded: ReturnType<typeof this.decodeAnnouncementPayload> | undefined;
      try {
        decoded = this.decodeAnnouncementPayload(payload);
        if (retry && (decoded.objectUrl !== item.url || !decoded.record))
          throw new GraffitiErrorCursorExpired("Pending announcement changed");

        // Authors read their complete personal copy. A shared copy sent from
        // another device can still tell us which message to release later.
        if (decoded.record && decoded.actor === recipient && !inbox.personalActor) {
          if (message.pinnedByMe)
            await this.cache.rememberPublished(
              decoded.objectUrl,
              recipient,
              serviceEndpoint,
              messageId,
            );
          return;
        }
        const result = await this.readAnnouncement(
          query,
          serviceEndpoint,
          { messageId, payload },
          decoded,
        );
        return { message, result };
      } catch (error) {
        // Only a malformed announcement can be skipped. A failed cache
        // write, for example, must prevent this inbox from advancing.
        if (!(error instanceof InvalidAnnouncement)) throw error;
        if (retry && !decoded)
          throw new GraffitiErrorCursorExpired("Pending announcement is unreadable");
        return { message, result: { error } };
      }
    });

    for await (const announcement of announcements) {
      if (!announcement?.result) continue;
      const { result, message } = announcement;
      if ("error" in result) {
        if ("retryUrl" in result && result.retryUrl !== undefined)
          progress?.postpone(message.messageId, result.retryUrl);
        yield { error: result.error };
        continue;
      }
      if ("deletionHint" in result) {
        yield { deletionHint: result.deletionHint };
        continue;
      }
      if (result.recheckedKey) yield { recheckedKey: result.recheckedKey };
      if (!result.object) continue;

      // URL lookups check size and schema later, before requesting retention.
      if (!isUrlLookup && inbox.personalActor && token && !message.pinnedByMe)
        await this.inboxes.pin(serviceEndpoint, message.messageId, token);

      yield {
        object: result.object,
        storageBucketKey: result.storageBucketKey,
        message,
      };
    }
    if (nextCursor !== undefined) progress?.advance(nextCursor);
  }

  // ── END    Reading from inboxes ────────────────────────────────────────────

  // ── BEGIN  Checking for deletions ──────────────────────────────────────────

  /** Release known copies with our current grants. Never scan an inbox just for cleanup. */
  private async unpinDeleted(
    url: string,
    author: string,
    session?: GraffitiSession | null,
  ) {
    if (!session) return;
    try {
      const { personalInbox, sharedInboxes } = this.sessions.resolveSession(session);
      const inboxes =
        author === session.actor ? [personalInbox, ...sharedInboxes] : [personalInbox];
      const ids = await this.cache.takeDeletedIds(url, session.actor);
      for (const { serviceEndpoint, token } of inboxes) {
        const messages = ids.get(serviceEndpoint);
        if (messages)
          await Promise.all(
            [...messages].map((id) => this.inboxes.unpin(serviceEndpoint, id, token)),
          );
      }
    } catch (error) {
      console.warn("Could not release deleted announcements:", error);
    }
  }

  /**
   * A URL has one current verified key. A hint asks us to check that key.
   * A missing key only counts if it is still current after the other reads
   * finish. A miss on an unrelated key says nothing about the object.
   *
   * A 404 is an observation about a key. We stop serving the cached
   * object, but a new announcement or explicit refresh can verify it again.
   * Never infer deletion from a DID failure, a timeout or an inbox alone.
   * To rotate keys, copy the same bytes, announce the new key, then
   * retire the old one after an overlap. The object URL stays the same.
   */
  private async checkDeletion(
    url: string,
    hint: DeletionEvidence | undefined,
    session?: GraffitiSession | null,
  ) {
    if (!hint) return;
    const recipient = session?.actor ?? null;

    const copies = await this.cache.lookupUrl(url, recipient);
    const { storageKey: currentKey } = copies;
    const mentions = (key: string) => hint.missing.has(key) || hint.replayed?.has(key);

    // Another search may have retired the key. Use this reader's verified
    // copies to tell a replay of that deletion from an unrelated miss.
    if (currentKey == null) {
      if (
        hint.checkBucket ||
        copies.hasMissingReceipts ||
        copies.entries.some((copy) => mentions(copy.storageKey))
      )
        return { deleted: currentKey === null, copies };
      return;
    }
    if (!hint.checkBucket && !mentions(currentKey)) return;

    // A cached miss is enough to retire a previously verified key. We don't
    // expect that same key to come back, so there's no need to recheck it.
    // Rotation announces a different key, which we verify with a fresh read.
    // An inbox hint alone still requires checking the bucket.
    const { actor } = this.objectUrlEncoder.decode(url);
    if (!hint.missing.has(currentKey)) {
      // Only probe a key this reader knows. A confirmed 404 applies to every reader.
      if (!copies.entries.length) return { deleted: false, copies };
      const bucket = await this.bucketFor(actor);
      if (await this.buckets.has(bucket, currentKey)) return;
    }

    // Keep a freshly verified alternative if the preferred key disappeared.
    // A concurrent change to the preferred key also supersedes this check.
    const recheckedKey = hint.alternative;
    const replacementKey =
      recheckedKey !== undefined &&
      recheckedKey !== currentKey &&
      !hint.missing.has(recheckedKey)
        ? recheckedKey
        : undefined;
    const isDeleted = await this.cache.retireKey(url, currentKey, replacementKey);
    if (!isDeleted) return;
    await this.unpinDeleted(url, actor, session);
    return { deleted: true, copies };
  }

  // ── END    Checking for deletions ──────────────────────────────────────────

  // ── BEGIN  URL lookup and deletion ─────────────────────────────────────────

  private authorOf(url: string) {
    try {
      return this.objectUrlEncoder.decode(url).actor;
    } catch {
      throw new GraffitiErrorNotFound("Invalid object URL");
    }
  }

  /**
   * A URL identifies the author and the expected bytes. The inbox supplies
   * the storage key. For the author, the personal inbox also has the full
   * list of channels and readers.
   */
  async getRecord<Schema extends JSONSchema>(
    requestedKind: Encodings.RecordKind,
    urlOrObject: string | GraffitiObjectUrl,
    schema: Schema,
    options: GraffitiReadOptions,
  ) {
    const { session, refresh, maxSize } = options;
    const matchesSchema = await compileGraffitiObjectSchema(schema);
    const url = unpackObjectUrl(urlOrObject);

    // Authors read their own personal copy. Other readers can also try shared inboxes.
    const recipient = session?.actor ?? null;
    const inboxes = this.inboxesFor(session, this.authorOf(url));
    const deletions = new DeletionChecks();
    const query: AnnouncementQuery = {
      target: { url, kind: requestedKind },
      recipient,
      refresh,
      maxSize,
      select: (object) =>
        isActorAllowedGraffitiObject(object, session) ? object : undefined,
    };

    let firstError: Error | undefined;
    const throwIfDeleted = async () => {
      const deletionCheck = await this.checkDeletion(
        url,
        deletions.take(url),
        session,
      ).catch((cause) => {
        if (cause instanceof GraffitiErrorCursorExpired) throw cause;
        firstError ??= cause instanceof Error ? cause : new Error(String(cause));
      });
      if (deletionCheck?.deleted) throw new GraffitiErrorNotFound("Object deleted");
    };

    // Try the verified key before polling any inbox. An outage or a missing
    // key still leaves other announcements to try, including a rotated key.
    const candidates: { inbox: InboxAccess; cached?: Services.InboxMessage[] }[] =
      inboxes.map((inbox) => ({ inbox }));
    if (!refresh) {
      const { entries, storageKey } = await this.cache.lookupUrl(url, recipient);
      if (storageKey === null) throw new GraffitiErrorNotFound("Object deleted");
      const cached = storageKey && findCachedAnnouncement(inboxes, entries, storageKey);
      if (cached) candidates.unshift(cached);
    }

    // TODO: I got to about here.

    // Another inbox may have an announcement even if the first one is unavailable.
    for (const { inbox, cached } of candidates) {
      const messages: Omit<Services.InboxMessage, "payload">[] = [];
      let object: GraffitiObjectBase | undefined;
      try {
        // Cached copies share one verified key. Read one and retain all of them.
        const results = this.readInbox(query, inbox, { cached: cached?.[0] });
        for await (const result of results) {
          if ("object" in result) {
            object = result.object;
            messages.push(result.message);
          } else if ("error" in result) {
            if (!(result.error instanceof InvalidAnnouncement))
              firstError ??= result.error;
          } else deletions.observe(result);
        }
      } catch (cause) {
        // Never conceal a revoked session behind a public copy.
        if (cause instanceof Services.GraffitiErrorUnauthorized) throw cause;
        firstError ??= cause instanceof Error ? cause : new Error(String(cause));
      }
      // Another inbox may still supply a rotated key. Wait for a match
      // or the last inbox before concluding that the URL is gone.
      if (!object) continue;
      await throwIfDeleted();

      // A URL alone reveals no channels to a reader other than the author.
      // Accept the messages only once the visible object passes both checks.
      const visibleObject = maskGraffitiObject(object, [], session?.actor);
      await limitObjectSize(visibleObject, maxSize);
      if (!matchesSchema(visibleObject)) {
        throw new GraffitiErrorSchemaMismatch(
          "Object exists but does not match the supplied schema",
        );
      }
      const { serviceEndpoint, token } = inbox;
      if (inbox.personalActor && token) {
        await Promise.all(
          (cached ?? messages)
            .filter((message) => !message.pinnedByMe)
            .map(({ messageId }) =>
              this.inboxes.pin(serviceEndpoint, messageId, token),
            ),
        );
      }
      return structuredClone(visibleObject);
    }
    await throwIfDeleted();
    throw firstError ?? new GraffitiErrorNotFound("Object not found");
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
   * Remove the author's stored bytes, then tell readers to check their copies.
   * An inbox message alone can neither establish authorship nor prove deletion.
   */
  async deleteRecord(
    requestedKind: Encodings.RecordKind,
    url: string | GraffitiObjectUrl,
    session: GraffitiSession,
  ) {
    const storedSession = this.sessions.resolveSession(session);
    const objectUrl = unpackObjectUrl(url);
    const author = this.authorOf(objectUrl);
    if (author !== storedSession.actor) {
      throw new GraffitiErrorForbidden("Cannot delete another actor's object");
    }

    // Key rotation and retried posts can leave several keys for one URL.
    // Read the author's personal copies and verify every key before deleting
    // any of them. A cached key could now hold a different record.
    const deletions = new DeletionChecks();
    const query: AnnouncementQuery = {
      target: { url: objectUrl, kind: requestedKind },
      recipient: author,
      refresh: true,
      select: (object) => object,
    };
    const storageKeys = new Set<string>();
    let object: GraffitiObjectBase | undefined;
    const personalInbox = { ...storedSession.personalInbox, personalActor: author };
    for await (const result of this.readInbox(query, personalInbox)) {
      if ("error" in result) {
        if (result.error instanceof InvalidAnnouncement) continue;
        // An unavailable key might still hold a valid copy.
        throw result.error;
      }
      if ("object" in result) {
        storageKeys.add(result.storageBucketKey);
        object = result.object;
      } else deletions.observe(result);
    }
    // Freshly verified bytes already establish presence. Only check a
    // deletion hint if we found no live copy and might have a stale cache.
    if (!object) {
      await this.checkDeletion(objectUrl, deletions.take(objectUrl), session);
      throw new GraffitiErrorNotFound(`Object ${objectUrl} not found`);
    }

    // An actor can move buckets after login. Check that the DID still
    // names the bucket for which this session holds credentials.
    const { serviceEndpoint, token } = storedSession.storageBucket;
    if ((await this.bucketFor(session.actor)) !== serviceEndpoint)
      throw new GraffitiErrorForbidden(
        "Your storage bucket has changed. Log in again to delete this object.",
      );
    // If interrupted, a retry can still find and remove the remaining keys.
    for (const key of storageKeys)
      await this.buckets.delete(serviceEndpoint, key, token);
    await this.cache.retireKey(objectUrl);

    // Only now can we release the pins and send the URL as a deletion hint.
    await this.unpinDeleted(objectUrl, author, session);
    await this.announce(object, storedSession);
    return object;
  }

  delete: Graffiti["delete"] = (url, session) =>
    this.sessions.withSessionErrors(session, () =>
      this.deleteRecord("object", url, session),
    );

  // ── END    URL lookup and deletion ─────────────────────────────────────────

  // ── BEGIN  Channel discovery ───────────────────────────────────────────────

  /**
   * A tombstone must reproduce the original object as visible to this query.
   * If the cache lost evidence needed to do that, expire the cursor. A hint
   * for a URL this reader never saw needs no tombstone.
   */
  private async tombstone<T extends GraffitiObjectBase>(
    query: AnnouncementQuery<T>,
    deletionCheck: NonNullable<Awaited<ReturnType<Protocol["checkDeletion"]>>>,
    expectReceipt: boolean,
  ) {
    const { recipient } = query;
    const { copies } = deletionCheck;
    const { entries: receipts, hasMissingReceipts } = copies;
    if (!receipts.length) {
      // Ignore hints for unseen objects. Expire a continuation that lost a receipt.
      if (expectReceipt || hasMissingReceipts)
        throw new GraffitiErrorCursorExpired(
          "Verified announcement is no longer cached",
        );
      return;
    }
    if (!deletionCheck.deleted) return;
    if (hasMissingReceipts)
      throw new GraffitiErrorCursorExpired("Missing verified copy of deleted object");

    const receipt =
      receipts.find((copy) => copy.storageKey === copies.storageKey) ?? receipts[0];
    const decoded = this.decodeAnnouncementPayload(receipt.payload);
    if (!decoded.record || decoded.record.kind === "media") return;

    if (decoded.record.size > recordSizeLimit(query)) return;
    // The bucket may still have the last download. Verify the bytes to
    // reconstruct the original view without reviving the deleted key.
    const verifiedRecord = await this.verifyAnnouncement(decoded, recipient, {
      refresh: false,
    }).catch(() => undefined);
    if (!verifiedRecord)
      throw new GraffitiErrorCursorExpired("Missing value of deleted object");

    const visibleObject = await query.select(
      verifiedRecord.object,
      verifiedRecord.channelAttestation,
    );
    if (visibleObject) return { object: visibleObject, tombstone: true as const };
  }

  /**
   * A new discovery and a continuation ask the same question. The cursor
   * remembers the channels, schema, reader and progress in each inbox.
   *
   * Refreshing discovery checks for new messages, including deletion hints.
   * It can reuse previous downloads. To recheck a particular record in
   * storage, use get with refresh enabled.
   *
   * Each cursor retries its own failed reads on later polls. If we can no
   * longer reconstruct a required tombstone, expire the cursor so the app
   * can rebuild its results.
   */
  private async *discoverFromInboxes<Schema extends JSONSchema>(
    initialCursor: DiscoveryCursor<Schema> | string,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ): GraffitiObjectStream<Schema> {
    const {
      session,
      refresh = true,
      maxSize = DEFAULT_DISCOVER_MAX_SIZE,
    } = normalizeGraffitiReadOptions(options);
    const recipient = session?.actor ?? null;

    const cursor =
      typeof initialCursor === "string"
        ? DiscoveryCursor.parse<Schema>(initialCursor, recipient)
        : initialCursor;
    const inboxes = this.inboxesFor(session);
    cursor.validateInboxes(inboxes);
    const { channels, schema, cursors: inboxCursors } = cursor;

    // The inbox filter only uses fields that look the same to every reader.
    // For each verified record, select checks access, matches the requested
    // channels against the attestation and applies the schema to the reader's view.
    const matchesSchema = await compileGraffitiObjectSchema<Schema>(schema);
    const inboxFilter = { channels, schema: transformSchema(schema).schema };
    const requestedChannels = [...new Set(channels)];
    const select = async (object: GraffitiObjectBase, attestation: Uint8Array) => {
      if (!isActorAllowedGraffitiObject(object, session)) return;
      // The author's verified personal copy has every channel. Other readers
      // can discover only the names in their query that match the attestation.
      const isAuthor = recipient === object.actor;
      const attestedChannels = new Set(
        isAuthor
          ? object.channels
          : (await this.channelAttestations.match(attestation, object.actor, channels))
              .channels,
      );
      const matchingChannels = requestedChannels.filter((name) =>
        attestedChannels.has(name),
      );
      if (!matchingChannels.length) return;

      const visibleObject = isAuthor
        ? object
        : {
            ...maskGraffitiObject(object, [], recipient),
            channels: matchingChannels,
          };
      if (matchesSchema(visibleObject) && (await fitsMaxSize(visibleObject, maxSize))) {
        return visibleObject;
      }
    };

    // All inboxes share the same verification and visibility rules.
    const abortController = new AbortController();
    const query: AnnouncementQuery<GraffitiObject<Schema>> = {
      target: inboxFilter,
      recipient,
      refresh,
      maxSize,
      select,
      signal: abortController.signal,
    };

    // Guests search the default shared inboxes. A signed-in reader searches
    // their personal inbox and the shared inboxes listed in their session.
    const inboxStreams = await Promise.all(
      inboxes.map(async (inbox) => {
        const origin = inbox.serviceEndpoint;
        const inboxCursor = inboxCursors[origin];
        // Resume from this inbox's cursor or use the same channel names
        // or personal aliases that the author used when sending the message.
        let { target } = query;
        if (inboxCursor !== undefined) target = { cursor: inboxCursor };
        else if (inbox.personalActor) {
          target = {
            ...inboxFilter,
            channels: await this.maskPersonalChannels(inbox.personalActor, channels),
          };
        }
        return {
          origin,
          messages: this.readInbox({ ...query, target }, inbox, { cursor }),
        };
      }),
    );

    // 1. Read the inboxes concurrently. Stream each matching URL once,
    // collect possible deletions and save each inbox's position as it finishes.
    const mergedResults = mergeInboxStreams(inboxStreams, (error) =>
      this.sessions.forgetIfUnauthorized(error, session),
    );
    const deletions = new DeletionChecks();
    const deliveredUrls = new Set<string>();
    try {
      for await (const result of mergedResults) {
        if ("error" in result) yield result;
        else if ("object" in result) {
          if (deliveredUrls.has(result.object.url)) continue;
          deliveredUrls.add(result.object.url);
          yield { object: result.object };
        } else deletions.observe(result);
      }
    } finally {
      abortController.abort();
    }

    // 2. Check each hinted URL once, after all inboxes have had a chance to
    // announce a new key. A deletion can supersede a result we just returned.
    // Concurrent discoveries share work but have independent cursors. An
    // already verified result may arrive while another scan observes its deletion.
    const checks = deletions.verify(cursor.deletionRetries, (url, evidence) =>
      this.checkDeletion(url, evidence, session),
    );
    for await (const check of checks) {
      if (check.error) {
        yield { error: check.error, origin: check.origin };
        continue;
      }
      const delivered = deliveredUrls.has(check.url);
      if (!cursor.isContinuation && !delivered) continue;
      const removal = await this.tombstone(
        query,
        check.result,
        delivered || check.retried,
      );
      if (removal) yield removal;
    }
    return { cursor: cursor.encode(recipient) };
  }

  discover: Graffiti["discover"] = (channels, schema, options) => {
    // Snapshot even reactive schemas, whose nested proxies cannot be structured-cloned.
    const cursor = new DiscoveryCursor([...channels], cloneGraffitiData(schema));
    return this.discoverFromInboxes(cursor, options);
  };

  continueDiscover = <Schema extends JSONSchema>(
    cursor: string,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ) => this.discoverFromInboxes<Schema>(cursor, options);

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

/**
 * The public client checks arguments to the Graffiti API at runtime.
 * It also exposes the two steps of posting so an outbox can save a post
 * with its final URL and publish it later.
 */
export class GraffitiDecentralized extends GraffitiRuntimeTypes {
  readonly preparePost: Protocol["preparePost"];
  readonly postPrepared: Protocol["postPrepared"];

  constructor(options?: GraffitiDecentralizedOptions) {
    const protocol = new Protocol(options);
    // Widen here to avoid expanding the recursive Graffiti schema types a second time.
    super(protocol as Graffiti);
    this.preparePost = protocol.preparePost;
    this.postPrepared = protocol.postPrepared;
  }
}
