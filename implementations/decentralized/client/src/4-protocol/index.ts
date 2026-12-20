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
  objectFromDecodedAnnouncement,
  pairTicketsWithAttestations,
  type InboxAccess,
  type AnnouncementQuery,
  DeletionChecks,
  DeletionEvidence,
  type DeletionHint,
  ObjectStorageKeys,
  ObjectMessages,
  type ObjectMessage,
  DiscoveryCursor,
  mergeInboxStreams,
} from "./src/announcements/index.js";
import { Media } from "./src/media.js";
import { Outbox, AlreadyDeleted, Delivery } from "./src/outbox/index.js";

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
  // the bytes ends that proof. Inboxes and readers may still retain copies.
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
  // Each primitive specifies a method. Additional methods
  // may be introduced in the future for each primitive to account for
  // new cryptographic threats, like quantum computers.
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

    // The outbox saves posts and deletions locally so get and discover
    // can see them while delivery runs in the background.
    // The outbox decides when to try again, including after a reload.
    // The callbacks below decide what to store and which inboxes to notify.
    this.outbox = new Outbox<PostData>(
      this.sessionEvents,
      {
        post: (post, session, delivery) =>
          this.sessions.withSessionErrors(session, () =>
            this.publish(post, session, delivery),
          ),
        delete: (url, session, pending, delivery) =>
          this.sessions.withSessionErrors(session, () =>
            this.deleteRecord("object", url, session, pending, delivery),
          ),
      },
      options?.gracePeriod,
    );
  }

  // ── BEGIN  Finding services ────────────────────────────────────────────────
  // These are some helpers to resolve service endpoints for the logged-in
  // actor and other actors.

  /** Find the inboxes to search for announcements. */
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

  /** Get an actor's bucket, which establishes authorship */
  async bucketFor(actor: string) {
    // A failed DID lookup tells us nothing about the contents of the bucket.
    let document: DIDDocument;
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
   * We can return its final URL to the app before uploading the record.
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
    // its content address. This allows us to rotate storage locations. For objects
    // with allowed lists, it also means that learning an object's URL (which could
    // be shared accidentally) does not implicitly grant a capability to read it.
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

    // If we can save the post locally, we don't have to wait for publication.
    // The outbox will call publish with the same object, bytes and storage key.
    await this.outbox.post({ object, data }, session);
    return object;
  };

  private sampleContentAddress?: Promise<string>;

  sizeOf: Graffiti["sizeOf"] = async (object, session) => {
    if (isPostedObject(object)) return objectSize(object);
    // Without the author's DID we can't bound the length of the URL.
    if (!session) return Infinity;

    // For these methods every content address takes up the same number
    // of characters. A sample lets us measure the URL without hashing the draft.
    const { actor } = session;
    this.sampleContentAddress ??= this.encodeContentAddress(new Uint8Array());
    return objectSize({
      ...postFields(object),
      actor,
      url: this.objectUrlEncoder.encode(actor, await this.sampleContentAddress),
    });
  };

  /**
   * Try a pending post or deletion now. Every intended inbox must accept the
   * announcement or deletion hint. A failed flush ends background retries.
   */
  flush: Graffiti["flush"] = async (url, session) => {
    // If there's nothing pending at this URL, flush needs no session.
    await this.outbox.flush(url, () => {
      this.sessions.resolveSession(session);
      return session;
    });
  };
  // ── END    Posting objects ─────────────────────────────────────────────────

  // ── BEGIN  Inbox pins ──────────────────────────────────────────────────────

  // Authors pin the copies they publish to their own personal and shared
  // inboxes. Readers only pin verified messages in their personal inbox.
  // The inbox service retries pin requests in the background.

  /** Ask an inbox to retain a copy on our behalf. */
  private async pinMessage(
    { serviceEndpoint, token }: AuthorizedService,
    messageId: string,
  ) {
    try {
      await this.inboxes.pin(serviceEndpoint, messageId, token);
    } catch (error) {
      // Retention is best effort. A failure cannot undo a publication or a read.
      console.warn("Could not request inbox retention", error);
    }
  }

  /** Retain verified messages from the reader's personal inbox. */
  private async pinPersonalMessages(
    { personalActor, serviceEndpoint, token }: InboxAccess,
    messages: Omit<Services.InboxMessage, "payload">[],
  ) {
    if (!personalActor || !token) return;

    // Both get and discover request pins before applying the app's schema.
    // Otherwise a pin could tell the inbox whether a local filter matched.
    await Promise.all(
      messages.map(async ({ messageId, pinnedByMe }) => {
        if (!pinnedByMe) await this.pinMessage({ serviceEndpoint, token }, messageId);
      }),
    );
  }

  // Readers keep one ID per object, so duplicate pins can survive deletion.
  // The author can release every copy found while looking up the keys to delete.
  private async unpinPersonalMessages(
    messages: { endpoint: string; messageId: string }[],
    session?: GraffitiSession | null,
  ) {
    if (!session) return;
    try {
      const { personalInbox } = this.sessions.resolveSession(session);
      const { serviceEndpoint, token } = personalInbox;
      await Promise.all(
        messages
          .filter(({ endpoint }) => endpoint === serviceEndpoint)
          .map(({ messageId }) =>
            this.inboxes.unpin(serviceEndpoint, messageId, token),
          ),
      );
    } catch (error) {
      console.warn("Could not release personal announcements:", error);
    }
  }

  /**
   * Find the author's announcements of the deleted keys in a shared inbox
   * and release their pins. This also works on a different device from
   * the one that published the object.
   */
  private async unpinSharedMessages(
    { serviceEndpoint, token }: AuthorizedService,
    url: string,
    deletedKeys: Set<string>,
  ) {
    try {
      const messages = this.inboxes.query(
        serviceEndpoint,
        { url, schema: {} },
        { token, refresh: true },
      );
      for await (const { messageId, payload } of messages) {
        let announcement: Encodings.InboxPayload;
        try {
          announcement = this.inboxPayloadEncoder.decode(payload);
        } catch {
          continue;
        }

        // Leave deletion hints and uploads under other keys alone.
        const { objectUrl, storageReference } = announcement;
        if (objectUrl !== url || !storageReference) continue;
        if (!deletedKeys.has(storageReference.key)) continue;

        // Pin status can be stale or unknown. Unpinning is idempotent and
        // only withdraws this account's request to retain the message.
        await this.inboxes.unpin(serviceEndpoint, messageId, token);
      }
    } catch (error) {
      console.warn("Could not release shared announcements:", error);
    }
  }

  // ── END    Inbox pins ──────────────────────────────────────────────────────

  // ── BEGIN  Publication ─────────────────────────────────────────────────────

  /**
   * Inboxes index messages by objects. To enable migration, personal inboxes
   * export the channel identifiers they index. Sending the actual names
   * would tell a recipient everywhere else we posted the object.
   *
   * We mask each channel so recipients can search for a name they
   * already know. The mask is recipient specific to avoid unnecessary
   * between-recipient channel correlation.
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
   * Announce an object's creation or deletion to the same set of inboxes.
   * A private post goes to each allowed actor's personal inbox. A public
   * post goes to our shared inboxes. Both also go to our personal inbox.
   */
  private async announce(
    { object, post }: { object: GraffitiObjectBase; post?: PostData },
    author: { personalInbox: AuthorizedService; sharedInboxes: AuthorizedService[] },
    pendingDelivery?: Delivery<PostData>,
  ) {
    // The outbox remembers which destinations still need the announcement.
    // We identify personal inboxes by actor and shared inboxes by endpoint.
    const delivery = pendingDelivery ?? new Delivery<PostData>();
    const { actor, channels, allowed, url: objectUrl } = object;

    // The inbox indexes the same object for a post and its deletion, so
    // the same queries find both. Only the URL goes in a deletion hint.
    const payload: Encodings.InboxPayload = post
      ? { objectUrl, storageReference: post.storageReference, kind: post.kind }
      : { objectUrl };
    if (payload.storageReference && allowed === null) payload.allowed = null;

    // We can pin copies sent to inboxes we have an authorized session with.
    // Deletion hints can expire.
    const messagesToPin: { inbox: AuthorizedService; messageId: string }[] = [];
    const sendToInbox = async (
      { serviceEndpoint, token }: InboxAccess,
      index: GraffitiObjectBase,
      copy: Encodings.InboxPayload,
    ) => {
      // Encode the payload to be sent as an opaque blob of bytes.
      const bytes = this.inboxPayloadEncoder.encode(encodingMethods.inboxPayload, copy);
      const messageId = await this.inboxes.send(serviceEndpoint, index, bytes);
      if (post && token !== undefined)
        messagesToPin.push({ inbox: { serviceEndpoint, token }, messageId });
    };

    // 1. Save the key in our own inbox before giving it to anyone else.
    // If publication is interrupted, we can still find the key to delete it.
    const sentToAuthor = await delivery.send(actor, async () => {
      const index = {
        ...object,
        channels: await this.maskPersonalChannels(actor, channels),
      };
      const copy = { ...payload };
      if (copy.storageReference) {
        // Only the author's payload includes the actual channel names.
        // We can't recover them from the attestation on a new device.
        if (channels.length) copy.channels = channels;
        // The author keeps every ticket in the order of the stored attestations.
        if (allowed) {
          const tickets = post?.allowedTickets;
          if (tickets?.length !== allowed.length)
            throw new Error("Expected one ticket per allowed actor");
          copy.allowed = allowed.map((actor, i) => ({ actor, ticket: tickets[i] }));
        }
      }
      await sendToInbox(author.personalInbox, index, copy);
    });
    // A failed deletion hint shouldn't prevent us from sending the others.
    if (post && !sentToAuthor) throw delivery.firstError;

    // 2. Send to the other recipients or to our shared inboxes.
    if (allowed) {
      // We already sent our own copy. Keep the original ticket positions.
      await Promise.all(
        allowed.map(async (recipient, index) => {
          if (recipient === actor) return;
          // Remember the actor even if looking up their inbox fails.
          await delivery.send(recipient, async () => {
            const serviceEndpoint = await this.personalInboxFor(recipient);
            const masked = await this.maskPersonalChannels(recipient, channels);
            const copy = { ...payload };
            if (copy.storageReference) {
              // A recipient gets just their ticket and its position in that same order.
              const ticket = post?.allowedTickets?.[index];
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
          delivery.send(inbox.serviceEndpoint, () =>
            sendToInbox(inbox, object, payload),
          ),
        ),
      );
      // Direct writes (including media) have no outbox to retry missed sends.
      // They need at least one shared copy. The outbox requires all of them.
      if (post && !pendingDelivery && !accepted.some(Boolean))
        throw delivery.firstError ?? new Error("No shared inbox available");
    }
    await Promise.all(
      messagesToPin.map(({ inbox, messageId }) => this.pinMessage(inbox, messageId)),
    );
  }

  /**
   * The outbox calls this to publish a post. On the first attempt we
   * upload the record and announce it. Once the upload succeeds we
   * only need to retry the announcements that didn't get through.
   */
  async publish(
    { object, data }: { object: GraffitiObjectBase; data: PostData },
    session: GraffitiSession,
    delivery?: Delivery<PostData>,
  ) {
    const { recordBytes, ...post } = data;
    const { key } = post.storageReference;

    // Make sure we are still posting from the same account (in case there
    // is a gap between preparing the post and publishing it)
    if (
      object.actor !== session.actor ||
      this.objectUrlEncoder.decode(object.url).actor !== session.actor
    )
      throw new GraffitiErrorForbidden("Cannot publish another actor's object");

    const { serviceEndpoint, token } =
      this.sessions.resolveSession(session).storageBucket;

    if (recordBytes) {
      // Put the encoded record in storage under its random key
      await this.buckets.put(serviceEndpoint, key, recordBytes, token);

      // Drop the upload bytes from the outbox before any inbox learns the key.
      // A retry can repeat the announcement but must never restore a deleted post.
      try {
        await delivery?.save(post);
      } catch (error) {
        // No inbox knows this key yet. Avoid leaving an unreachable upload.
        await this.buckets.delete(serviceEndpoint, key, token).catch(console.warn);
        throw error;
      }
    } else if (!(await this.buckets.has(serviceEndpoint, key))) {
      throw new AlreadyDeleted("The uploaded post has been removed");
    }

    // Announce it to the inboxes. If we lose the reply, someone may still
    // have received the announcement, so the outbox leaves the record in place.
    const author = this.sessions.resolveSession(session);
    await this.announce({ object, post }, author, delivery);
  }

  // ── END    Publication ─────────────────────────────────────────────────────

  // ── BEGIN  Reading from inboxes ────────────────────────────────────────────

  private decodeAnnouncementPayload(bytes: Uint8Array) {
    try {
      const payload = this.inboxPayloadEncoder.decode(bytes);
      // If there is no storage reference, this is just a deletion hint
      if (!payload.storageReference) return payload;
      // Otherwise, also decode the URL into its components,
      // which we need to process regular announcements
      const address = this.objectUrlEncoder.decode(payload.objectUrl);
      return { ...payload, ...address };
    } catch (cause) {
      throw new InvalidAnnouncement("Invalid inbox message metadata", { cause });
    }
  }

  /**
   * Fetch the record from the author's bucket and check it against the
   * URL. Then check each channel and recipient claimed by the announcement.
   *
   * @returns The object with every channel we could verify from the
   *   announcement and the search. Callers still restrict what the reader sees.
   */
  async verifyAnnouncement(
    /** Decoded announcement from {@link decodeAnnouncementPayload} */
    decoded: DecodedAnnouncement,
    /** The actor reading the announcement, if signed in. */
    recipient: string | null,
    /**
     * Include the channels we're looking for. Set refresh to false to allow
     * the bucket to reuse previously downloaded bytes.
     */
    { refresh = true, channels = [] }: { refresh?: boolean; channels?: string[] } = {},
  ) {
    const { actor: author, contentAddress, storageReference, allowed } = decoded;

    // A single ticket is only for the named recipient. The author needs
    // the complete list. Reject a misdirected copy before asking the bucket
    // so a failed read of that copy can't block deletion.
    if (
      allowed != null &&
      !Array.isArray(allowed) &&
      (allowed.actor !== recipient || recipient === author)
    )
      throw new InvalidAnnouncement("Ticket is not for this reader");

    // Work out how the content address is encoded to compare to it later
    let expectedContentAddress: Uint8Array;
    let contentAddressMethod: string;
    try {
      expectedContentAddress = await this.stringEncoder.decode(contentAddress);
      contentAddressMethod =
        await this.contentAddresses.getMethod(expectedContentAddress);
    } catch (cause) {
      // A malformed address will never verify, even if storage comes back online.
      throw new InvalidAnnouncement("Invalid content address", { cause });
    }

    const bucket = await this.bucketFor(author);
    // Fetch the announced record from the author's bucket
    // The existence and contents of the record in the bucket
    // establish the object's validity without signing keys.
    // Enforce the advertised size even if the announcement lied.
    const recordBytes = await this.buckets.get(bucket, storageReference.key, {
      maxBytes: storageReference.size,
      refresh,
    });

    // Keep DID and bucket errors separate from invalid announcements.
    try {
      // The announcement must be honest about the actual size of the record
      if (recordBytes.byteLength !== storageReference.size)
        throw new Error("Announced size does not match the stored record");

      // Make sure the object content address matches the object content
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

      // Check the names the sender claimed and the ones we searched for in
      // one go. Our own copy has to be complete even without the search.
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
   * Read one inbox message in the context of a query. Return the verified
   * object and where we found it, or a deletion hint to check later.
   * The caller still has to check access and mask the object for the reader.
   *
   * Return undefined to skip an unrelated message. If a service is
   * temporarily unavailable, return the error and enough information for
   * discovery to retry the message on a later poll.
   *
   * @throws {@link InvalidAnnouncement} if the message is malformed
   *   or its claims don't match the record.
   */
  private async readAnnouncement(
    message: Services.InboxMessage,
    inbox: InboxAccess,
    query: AnnouncementQuery,
    retry?: { id: string; url: string },
  ): Promise<
    | {
        object: GraffitiObjectBase;
        copy: {
          endpoint: string;
          messageId: string;
          storageKey: string;
          pinnedByMe?: boolean;
        };
      }
    | { deletionHint: DeletionHint }
    | { error: Error; retry: { id: string; url: string } }
    | undefined
  > {
    const { messageId, payload, pinnedByMe } = message;
    const { serviceEndpoint, personalActor } = inbox;
    const { recipient, kind = "object", refreshBucket = false } = query;
    const decoded = this.decodeAnnouncementPayload(payload);
    const { objectUrl: url, storageReference } = decoded;

    if (retry) {
      // A retry must still point to the object we were trying to read.
      const sameAnnouncement =
        messageId === retry.id && url === retry.url && storageReference !== undefined;
      if (!sameAnnouncement)
        throw new InvalidAnnouncement("Pending announcement changed");
    }

    // Get and delete ask for one URL. The inbox matched the sender's
    // index, but the payload could still point to a different object.
    if (query.url !== undefined && url !== query.url) return;

    // Defer deletion checks until we've seen all the announcements. During
    // key rotation we may still be verifying a new key for this URL when
    // we learn that the old one is gone.
    if (!storageReference) return { deletionHint: { url, origin: serviceEndpoint } };

    // A different record kind can never match. We still check the kind
    // against the stored bytes before accepting an announcement.
    if (decoded.kind && decoded.kind !== kind) return;

    // Only our personal copy has all our channels and tickets. We can
    // still learn about a deletion from any inbox.
    if (decoded.actor === recipient && !personalActor) return;

    // Bound the download before asking the bucket for any bytes. The
    // caller checks the size of the object as the reader will see it.
    if (storageReference.size > maxRecordBytes(query.maxSize)) return;

    const storageKey = storageReference.key;

    // If we've verified this key before, we can reuse the bucket's
    // cached bytes. We still check the claims in this announcement.
    const cached = await this.objectStorageKeys.lookup(url);
    const known = cached.storageReferences?.some(({ key }) => key === storageKey);

    let object: GraffitiObjectBase;
    try {
      object = await this.verifyAnnouncement(decoded, recipient, {
        channels: query.channels,
        // A retired key can still have cached bytes for a tombstone.
        // Check storage before accepting it again.
        refresh: !known || refreshBucket,
      });
    } catch (cause) {
      if (cause instanceof GraffitiErrorNotFound) {
        // Anyone can supply a nonexistent key. A 404 is evidence of
        // deletion only if we previously verified the object at that key.
        if (known)
          return {
            deletionHint: { url, origin: serviceEndpoint, missingKey: storageKey },
          };
        // Another discovery may have already removed the key. We still
        // owe this reader a tombstone, or a signal to restart the search.
        if (query.isContinuation && !cached.storageReferences?.length)
          return { deletionHint: { url, origin: serviceEndpoint } };
        return;
      }
      if (cause instanceof InvalidAnnouncement) throw cause;
      if (cause instanceof GraffitiErrorTooLarge)
        throw new InvalidAnnouncement("Invalid inbox object", { cause });

      // Someone's storage bucket may be temporarily offline (or we are).
      // Return the message ID and URL so discovery can retry later.
      const error = cause instanceof Error ? cause : new Error(String(cause));
      return { error, retry: { id: messageId, url } };
    }

    await this.objectMessages.remember(url, {
      reader: recipient,
      endpoint: serviceEndpoint,
      messageId,
    });
    // A concurrent deletion can remove the key during verification.
    // If that happened, check the bucket again before remembering it.
    const saved = await this.objectStorageKeys.remember(cached, storageReference);
    if (!saved) return this.readAnnouncement(message, inbox, query, retry);

    return {
      object,
      copy: { endpoint: serviceEndpoint, messageId, storageKey, pinnedByMe },
    };
  }

  /**
   * Read announcements from one inbox and yield the results as they are ready.
   * Get and delete read the messages once. Discovery also has a cursor
   * so it can revisit messages it couldn't verify on a previous poll.
   */
  private async *readAnnouncements(
    arrivals: ReturnType<Services.Inboxes["query"]>,
    inbox: InboxAccess,
    query: AnnouncementQuery,
    cursor?: DiscoveryCursor<JSONSchema>,
  ) {
    const { serviceEndpoint, token } = inbox;
    const progress = cursor?.beginInbox(serviceEndpoint);

    // Start any retries before waiting for new arrivals. The reads run in
    // parallel so a slow retry can't hold up a new match either.
    let nextCursor: string | undefined;
    async function* messages() {
      if (progress) yield* progress.due;
      nextCursor = (yield* arrivals).cursor;
    }

    // Verify up to 128 messages at a time, in any order.
    const results = mapConcurrent(messages(), 128, async (item) => {
      query.signal?.throwIfAborted();
      let message: Services.InboxMessage | undefined;
      let retry: { id: string; url: string } | undefined;
      if ("messageId" in item) {
        message = item;
      } else {
        // For a retry we only have the ID and URL. Fetch the original payload.
        retry = item;
        try {
          message = await this.inboxes.getMessage(serviceEndpoint, retry.id, { token });
        } catch (cause) {
          if (cause instanceof Services.GraffitiErrorUnauthorized) throw cause;
          const error = cause instanceof Error ? cause : new Error(String(cause));
          return { error, retry };
        }
        // This cursor never returned an object for a failed read, so
        // if the message is gone there's nothing to retract.
        if (!message) return;
      }

      try {
        return await this.readAnnouncement(message, inbox, query, retry);
      } catch (error) {
        // A bad announcement affects only this message. Other failures, such
        // as a failed cache write, must prevent the inbox cursor from advancing.
        if (error instanceof InvalidAnnouncement) return { error };
        throw error;
      }
    });

    for await (const result of results) {
      if (!result) continue;
      if ("retry" in result && result.retry) {
        progress?.postpone(result.retry.id, result.retry.url);
        yield { error: result.error };
      } else yield result;
    }

    // Save the new position and any failed reads together. If the stream
    // was interrupted, the next poll can resume from the previous position.
    if (nextCursor !== undefined) progress?.advance(nextCursor);
  }

  // ── END    Reading from inboxes ────────────────────────────────────────────

  // ── BEGIN  Checking for deletions ──────────────────────────────────────────

  /**
   * An older key might have been reused. If it still exists, check that
   * it holds the bytes identified by the URL before relying on it.
   */
  private async stillHoldsObject(
    bucket: string,
    { key, size }: Encodings.StorageReference,
    contentAddress: string,
  ) {
    let bytes: Uint8Array;
    try {
      bytes = await this.buckets.get(bucket, key, { maxBytes: size, refresh: true });
    } catch (error) {
      if (
        error instanceof GraffitiErrorNotFound ||
        error instanceof GraffitiErrorTooLarge
      )
        return false;
      throw error;
    }
    if (bytes.byteLength !== size) return false;
    const expected = await this.stringEncoder.decode(contentAddress);
    const method = await this.contentAddresses.getMethod(expected);
    const actual = await this.contentAddresses.register(method, bytes);
    return equalBytes(actual, expected);
  }

  /**
   * Forget missing keys and return the URL and saved message of a
   * confirmed deletion. Return undefined if there's nothing to report.
   * A failed bucket check leaves the keys in place for a later poll.
   */
  private async checkDeletion(
    evidence: DeletionEvidence,
    options: {
      session?: GraffitiSession | null;
      maxSize?: number;
      needsTombstone?: boolean;
    },
  ) {
    const { url, hasInboxHint, freshlyVerifiedKey } = evidence;
    const { session, maxSize, needsTombstone } = options;

    // A fresh bucket read settles an inbox hint. We still need to
    // forget any other keys that returned 404.
    if (evidence.missingKeys.size === 0) {
      if (!hasInboxHint) return;
      if (freshlyVerifiedKey !== undefined) return;
    }

    const [{ storageReferences }, messages] = await Promise.all([
      this.objectStorageKeys.lookup(url),
      this.objectMessages.lookup(url),
    ]);
    const message = messages?.find(({ reader }) => reader === (session?.actor ?? null));
    const missingKeys = new Set(evidence.missingKeys);

    // If only other readers saw this URL, ignore hints for this reader.
    // A bucket miss still matters to everyone who verified that key.
    const otherReadersOnly = messages !== undefined && !message;
    if (otherReadersOnly && !missingKeys.size) return;

    // A missing list of keys proves nothing. An empty list means another
    // read already confirmed deletion, and this cursor may need it too.
    if (!storageReferences) {
      if (message && needsTombstone)
        throw new GraffitiErrorCursorExpired("Missing storage keys");
      return;
    }
    const [preferred, ...alternatives] = storageReferences;
    if (!preferred) return otherReadersOnly ? undefined : { url, message };

    // A hint only names the URL. Check the most recently learned key unless we
    // already have a fresh answer from the bucket.
    const { actor, contentAddress } = this.objectUrlEncoder.decode(url);
    let bucket: string | undefined;
    const alreadyChecked =
      preferred.key === freshlyVerifiedKey || missingKeys.has(preferred.key);
    if (hasInboxHint && !alreadyChecked) {
      bucket = await this.bucketFor(actor);
      if (!(await this.buckets.has(bucket, preferred.key)))
        missingKeys.add(preferred.key);
    }
    if (missingKeys.size === 0) return;

    // During rotation an older key might still hold the object.
    if (missingKeys.has(preferred.key)) {
      for (const reference of alternatives) {
        const { key, size } = reference;
        if (missingKeys.has(key)) continue;
        if (key === freshlyVerifiedKey) break;
        bucket ??= await this.bucketFor(actor);
        if (size > maxRecordBytes(maxSize)) {
          // Don't promote a key we couldn't check under this read limit.
          if (await this.buckets.has(bucket, key)) return;
        } else if (await this.stillHoldsObject(bucket, reference, contentAddress))
          break;
        missingKeys.add(key);
      }
    }

    // Remove all missing keys together. Another discovery may have verified
    // a replacement while we were waiting for the bucket.
    const lastKeyRemoved = await this.objectStorageKeys.retire(url, missingKeys);
    if (!lastKeyRemoved || otherReadersOnly) return;
    if (message) await this.unpinPersonalMessages([message], session);
    return { url, message };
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
   * Find the first inbox with a verified copy of this URL. A post can
   * have several announcements in one inbox, for example if the author
   * has rotated its storage key.
   *
   * Return the object and its verified copies, along with any service error.
   * Get needs one valid copy. Delete must be sure we checked every key.
   */
  private async lookupRecord(
    url: string,
    kind: Encodings.RecordKind,
    inboxes: InboxAccess[],
    { session, refresh = false, maxSize }: GraffitiReadOptions,
  ) {
    // An empty list means we saw the last verified key disappear.
    // A refresh can still find a replacement.
    if (!refresh) {
      const { storageReferences } = await this.objectStorageKeys.lookup(url);
      if (storageReferences?.length === 0) return { object: undefined };
    }

    const evidence = new DeletionEvidence(url);
    let error: Error | undefined;

    const readInbox = async (inbox: InboxAccess, refresh: boolean) => {
      const copies = [];
      let object: GraffitiObjectBase | undefined;
      try {
        const messages = this.inboxes.query(
          inbox.serviceEndpoint,
          { url, schema: {} },
          { token: inbox.token, refresh },
        );
        // After a 404, an older key may still have cached bytes. Check the
        // bucket before accepting those bytes as proof the object still exists.
        const refreshBucket = refresh || evidence.missingKeys.size > 0;
        const results = this.readAnnouncements(messages, inbox, {
          url,
          kind,
          recipient: session?.actor ?? null,
          maxSize,
          refreshBucket,
        });
        for await (const result of results) {
          if ("object" in result) {
            if (!isActorAllowedGraffitiObject(result.object, session)) continue;
            object = result.object;
            copies.push(result.copy);
            if (refreshBucket) {
              // A fresh read can supersede an earlier 404 for this key.
              evidence.missingKeys.delete(result.copy.storageKey);
              evidence.freshlyVerifiedKey = result.copy.storageKey;
            }
          } else if ("deletionHint" in result) {
            evidence.observe(result);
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
      if (object) return { object, inbox, copies };
    };

    // Try cached results first unless asked to refresh. If none of
    // them work, ask the inboxes again.
    const search = async (refresh: boolean) => {
      for (const inbox of inboxes) {
        const found = await readInbox(inbox, refresh);
        if (found) return found;
      }
    };
    const cached = refresh ? undefined : await search(false);
    const found = cached ?? (await search(true));

    // A deletion can invalidate a cached result. Check even if we found
    // nothing, so the next lookup won't try the same missing keys.
    const deletion = await this.checkDeletion(evidence, { session, maxSize }).catch(
      (cause) => {
        if (cause instanceof GraffitiErrorCursorExpired) throw cause;
        error ??= cause instanceof Error ? cause : new Error(String(cause));
      },
    );
    if (found && !deletion) {
      const { object, inbox, copies } = found;
      return { object, inbox, copies, error };
    }
    return { object: undefined, error };
  }

  /**
   * Look up a local post or verify a published record against the author's bucket.
   *
   * @returns The object as the reader can see it. Only the author sees
   *   channel names when looking up an object by URL.
   * @throws {@link GraffitiErrorNotFound} if no accessible copy is found.
   * @throws {@link GraffitiErrorSchemaMismatch} if the reader's view
   *   doesn't match the schema.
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

    // A URL tells us the author and content address, but we still need an
    // inbox to tell us the storage key unless the post is in our outbox.
    const pending =
      requestedKind === "object" && (await this.outbox.changes.get(url, session));
    const { object, inbox, copies, error } = pending
      ? { object: pending }
      : await this.lookupRecord(url, requestedKind, inboxes, options);
    if (!object) throw error ?? new GraffitiErrorNotFound("Object not found");

    // Apply exactly the same visibility, size and schema checks to local
    // and published posts. Only the author sees channels on a URL lookup.
    const visible = maskGraffitiObject(object, [], session?.actor);
    await limitObjectSize(visible, maxSize);
    if (inbox && copies) await this.pinPersonalMessages(inbox, copies);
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
   * Delete an object or media descriptor from the author's bucket, then
   * announce the deletion.
   *
   * @returns The deleted object or descriptor as the author saw it.
   * @throws {@link GraffitiErrorForbidden} if the session belongs to another actor
   *   or the author has changed buckets since login.
   * @throws {@link GraffitiErrorNotFound} if no live copy is found.
   */
  async deleteRecord(
    requestedKind: Encodings.RecordKind,
    url: string | GraffitiObjectUrl,
    session: GraffitiSession,
    queued?: { object: GraffitiObjectBase; data?: PostData },
    delivery?: Delivery<PostData>,
  ) {
    const storedSession = this.sessions.resolveSession(session);
    const objectUrl = unpackObjectUrl(url);
    const { actor: author, contentAddress } = this.decodeObjectUrl(objectUrl);
    if (author !== storedSession.actor) {
      throw new GraffitiErrorForbidden("Cannot delete another actor's object");
    }

    // Storage was already deleted. Only the failed hints need another attempt.
    if (queued && delivery?.retryingSends) {
      await this.announce({ object: queued.object }, storedSession, delivery);
      return queued.object;
    }

    // 1. Find the storage keys in our own inbox. During a rotation,
    // several keys can hold the same object. Verify the current bytes
    // at each key before deleting anything, in case a key has been reused.
    const lookup = await this.lookupRecord(
      objectUrl,
      requestedKind,
      this.inboxesFor(session, author),
      { session, refresh: true },
    );
    // An unavailable bucket could hide a valid copy. Stop before
    // deleting anything so we can try the whole operation again.
    if (lookup.error) throw lookup.error;

    // We can finish a queued deletion after losing the bucket's reply.
    // We still have the object needed to send its deletion hint.
    const object = lookup.object ?? queued?.object;
    if (!object || object.url !== objectUrl || object.actor !== author)
      throw new GraffitiErrorNotFound("Object not found");

    const copies = lookup.copies ?? [];
    const storageKeys = new Set(copies.map(({ storageKey }) => storageKey));

    // 2. Delete every verified copy. The author may have moved buckets
    // since login, so check that our credentials are for the same bucket.
    const { serviceEndpoint, token } = storedSession.storageBucket;
    if ((await this.bucketFor(session.actor)) !== serviceEndpoint)
      throw new GraffitiErrorForbidden(
        "Your storage bucket has changed. Log in again to delete this object.",
      );

    // A cancelled upload may never have reached our inbox. Its key came
    // from this device. Check the bytes in case the author reused that key.
    const reference = queued?.data?.storageReference;
    if (
      reference &&
      !storageKeys.has(reference.key) &&
      (await this.stillHoldsObject(serviceEndpoint, reference, contentAddress))
    )
      storageKeys.add(reference.key);

    const cached = await this.objectStorageKeys.lookup(objectUrl);
    const keysToForget = new Set<string>();
    try {
      for (const key of storageKeys) {
        await this.buckets.delete(serviceEndpoint, key, token);
        keysToForget.add(key);
      }
      // Once all deletes succeed, also forget any old keys the inbox no
      // longer advertises. We can't safely delete them without rechecking them.
      if (storageKeys.size) {
        for (const { key } of cached.storageReferences ?? []) keysToForget.add(key);
      }
    } finally {
      // If interrupted, forget only the keys we managed to delete.
      if (keysToForget.size)
        await this.objectStorageKeys.retire(objectUrl, keysToForget);
    }

    // 3. Release our pins and announce the deletion. Only public posts went
    // to shared inboxes. Look up those pins in the background so a slow
    // inbox can't delay the announcement.
    if (storageKeys.size && !object.allowed) {
      for (const inbox of storedSession.sharedInboxes)
        void this.unpinSharedMessages(inbox, objectUrl, storageKeys);
    }
    await this.unpinPersonalMessages(copies, session);
    await this.announce({ object }, storedSession, delivery);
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
   * Reconstruct the original object for a tombstone. The app needs to know
   * which result to remove, and a deletion hint only gives us the URL.
   *
   * @returns The verified object, or undefined for a different kind or size.
   *   The caller applies the same visibility rules as for new announcements.
   * @throws {@link GraffitiErrorCursorExpired} if we lost the announcement
   *   or stored bytes needed to reconstruct the object.
   */
  private async tombstoneObject(
    query: AnnouncementQuery,
    { url, message }: { url: string; message?: ObjectMessage },
    inboxes: InboxAccess[],
  ) {
    // We know the object was deleted. If the saved message is gone,
    // the caller must rebuild the results from a fresh discovery.
    const inbox = inboxes.find(
      ({ serviceEndpoint }) => serviceEndpoint === message?.endpoint,
    );
    if (!message || !inbox)
      throw new GraffitiErrorCursorExpired("Missing original message");
    const original = await this.inboxes.getMessage(
      message.endpoint,
      message.messageId,
      { token: inbox.token },
    );
    if (original?.messageId !== message.messageId)
      throw new GraffitiErrorCursorExpired("Missing original message");

    // The bucket may still have the original bytes cached. Verify them
    // as usual, but don't restore the deleted key to ObjectStorageKeys.
    try {
      const decoded = this.decodeAnnouncementPayload(original.payload);
      if (decoded.objectUrl !== url || !decoded.storageReference)
        throw new InvalidAnnouncement("Invalid original message");
      if (
        decoded.kind === "media" ||
        decoded.storageReference.size > maxRecordBytes(query.maxSize)
      )
        return;
      return await this.verifyAnnouncement(decoded, query.recipient, {
        channels: query.channels,
        refresh: false,
      });
    } catch {
      throw new GraffitiErrorCursorExpired(
        "Missing announcement or value of deleted object",
      );
    }
  }

  /**
   * Read each inbox concurrently. Return a matching object as soon as we
   * verify it, but wait for all inboxes before reporting deletions.
   */
  private async *discoverFromInboxes<Schema extends JSONSchema>(
    cursor: DiscoveryCursor<Schema>,
    inboxes: InboxAccess[],
    {
      session,
      refresh = true,
      maxSize = DEFAULT_DISCOVER_MAX_SIZE,
    }: GraffitiReadOptions,
  ) {
    const recipient = session?.actor ?? null;
    const { channels, schema, cursors: inboxCursors } = cursor;

    // The channels and allowed list in an inbox index can differ from
    // what a reader sees. Send only the parts of the schema the inbox
    // can safely filter on. Check the full schema on the reader's view.
    const matchesSchema = await compileGraffitiObjectSchema<Schema>(schema);
    const inboxSchema = transformSchema(schema).schema;

    // Apply the same visibility rules to new objects and tombstones.
    const requestedChannels = new Set(channels);
    const visibleToReader = async (object: GraffitiObjectBase) => {
      if (!isActorAllowedGraffitiObject(object, session)) return;
      if (!object.channels.some((channel) => requestedChannels.has(channel))) return;
      const visible = maskGraffitiObject(object, channels, recipient);
      if (await fitsMaxSize(visible, maxSize)) return visible;
    };

    const abortController = new AbortController();
    const query: AnnouncementQuery = {
      recipient,
      maxSize,
      channels,
      signal: abortController.signal,
      isContinuation: cursor.isContinuation,
    };

    // 1. Search the shared inboxes and, if signed in, our personal inbox.
    // Each inbox has its own cursor, so we can resume them independently.
    const protocol = this;
    async function* readInbox(inbox: InboxAccess) {
      const { serviceEndpoint, personalActor, token } = inbox;
      const saved = inboxCursors[serviceEndpoint];
      // Search personal inboxes with the same masks we used in announce.
      const filter =
        saved !== undefined ? { cursor: saved } : { channels, schema: inboxSchema };
      if (personalActor && filter.channels)
        filter.channels = await protocol.maskPersonalChannels(personalActor, channels);

      const messages = protocol.inboxes.query(serviceEndpoint, filter, {
        token,
        refresh,
      });
      const results = protocol.readAnnouncements(messages, inbox, query, cursor);
      for await (const result of results) {
        // Retain each verified personal copy, even if another inbox
        // returned it first or the app's schema filters it out.
        if ("object" in result) {
          const object = await visibleToReader(result.object);
          if (!object) continue;
          await protocol.pinPersonalMessages(inbox, [result.copy]);
          yield { object };
        } else yield result;
      }
    }

    // Start each search independently. A slow personal inbox shouldn't
    // hold up matches from shared inboxes.
    const inboxStreams = inboxes.map((inbox) => ({
      origin: inbox.serviceEndpoint,
      messages: readInbox(inbox),
    }));

    // Return matches as they arrive, once per URL. Collect deletion hints
    // until every inbox has had a chance to announce a replacement key.
    const mergedResults = mergeInboxStreams(inboxStreams, (error) =>
      this.sessions.forgetIfUnauthorized(error, session),
    );
    const deletions = new DeletionChecks();
    const deliveredUrls = new Set<string>();
    try {
      for await (const result of mergedResults) {
        if ("object" in result) {
          const { object } = result;
          if (deliveredUrls.has(object.url) || !matchesSchema(object)) continue;
          deliveredUrls.add(object.url);
          yield { object };
        } else if ("deletionHint" in result) {
          deletions.observe(result);
        } else {
          yield result;
        }
      }
    } finally {
      // If the caller stops reading, don't start any more bucket reads.
      abortController.abort();
    }

    // 2. Check each possible deletion once per URL, including any checks
    // that failed on an earlier poll and are due for another try.
    const checks = deletions.verify(cursor.deletionRetries, async (evidence) => {
      // A fresh scan can retract only what it returned in this scan.
      const needsTombstone = cursor.isContinuation || deliveredUrls.has(evidence.url);
      const deletion = await this.checkDeletion(evidence, {
        session,
        maxSize,
        needsTombstone,
      });
      if (needsTombstone && deletion) {
        const original = await this.tombstoneObject(query, deletion, inboxes);
        if (original) return visibleToReader(original);
      }
    });
    for await (const check of checks) {
      if (check.result) {
        if (matchesSchema(check.result))
          yield { object: check.result, tombstone: true as const };
      } else {
        this.sessions.forgetIfUnauthorized(check.error, session);
        yield { error: check.error, origin: check.origin };
      }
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

  // TODO: good after here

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
