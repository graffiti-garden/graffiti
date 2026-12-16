import type { GraffitiObjectBase, JSONSchema } from "@graffiti-garden/api";
import type { DIDDocument } from "did-resolver";

export interface DecentralizedIdentifiers {
  /**
   * Resolve a [decentralized identifier (DID)](https://www.w3.org/TR/did-1.0/) into
   * its [DID document](https://www.w3.org/TR/did-1.0/#dfn-did-documents).
   *
   * A resolver may reuse a document for up to an hour. If resolution fails,
   * it may report the same error for up to one second before trying again.
   * Even a missing document can be temporary. A resolution error says
   * nothing about whether a service or one of its records still exists.
   *
   * @returns Returns the [DID document](https://www.w3.org/TR/did-1.0/#dfn-did-documents)
   *   associated with the DID.
   * @throws If the DID method is unrecognized. The DID method is embedded within the
   *   DID such as "did:my-method:".
   * @throws An ordinary `Error` if the DID document is missing or unavailable.
   *   A resolver must never report a lookup failure as `GraffitiErrorNotFound`.
   */
  resolve(
    /**
     * A [decentralized identifier (DID)](https://www.w3.org/TR/did-1.0/).
     */
    did: string
  ): Promise<DIDDocument>;
}

/**
 * A request that needs the user to visit another page before it can finish.
 */
export type Redirect = {
  /**
   * The URL to visit to continue the request.
   */
  redirect: URL;
  /**
   * An opaque ID unique to this redirect. Save it with the pending login
   * before navigating. On return, pass it to the same service's readCallback.
   */
  requestId: string;
};

/**
 * A provider that guides users through the process of creating a Graffiti account,
 * or finding their existing account. Such a provider is not strictly necessary: a
 * user can technically sign up for various component services (a {@link StorageBuckets | bucket},
 * {@link Inboxes | inboxes}) and wire them into a {@link DecentralizedIdentifiers | DID},
 * which they manage themselves (including the
 * DID's rotation key). However, while this personal management is supported for power users, most
 * users are expected to use an account provider which automatically glue these pieces together and manage
 * their identity keys (but not encryption keys).
 */
export interface AccountProviders {
  /**
   * Create an identity at the given provider.
   *
   * @returns The new actor’s DID, or a {@link Redirect} to finish creating it.
   * @throws If the provider cannot start or complete creation.
   */
  create(
    /**
     * The URL of the account provider where the user wants to create an account.
     */
    providerEndpoint: string,
  ): Promise<{ actor: string } | Redirect>;

  /**
   * Ask the user to choose an existing identity at the given provider.
   *
   * @returns The chosen actor’s DID, or a {@link Redirect} to finish choosing one.
   * @throws If the provider cannot start or complete selection.
   */
  choose(
    /**
     * The URL of the account provider where the user wants to log in.
     */
    providerEndpoint: string,
  ): Promise<{ actor: string } | Redirect>;

  /**
   * Complete a pending account request after redirect.
   *
   * @returns Returns the account's [decentralized identifier](https://www.w3.org/TR/did-1.0/),
   *   or `undefined` if there is no matching pending return.
   *   A nonmatch leaves the request available to finish in another tab.
   * @throws If the matching return reports cancellation or cannot be completed.
   */
  readCallback(
    /**
     * The request ID from the {@link Redirect} returned by `create` or `choose`.
     */
    requestId: string,
  ): Promise<string | undefined>;
}

/**
 * Obtain and revoke access to services from their issuer. A single grant can
 * cover several service endpoints that share an issuer.
 */
export interface AuthorizationIssuers {
  /**
   * Request access to all of the given service endpoints.
   *
   * @returns An access token, or a {@link Redirect} to authorize access.
   * @throws If the issuer cannot grant the requested access.
   */
  authorize(
    /**
     * The issuer endpoint reported by the services the user wants to access.
     */
    issuerEndpoint: string,
    /**
     * The service endpoints to request access to. Each must use this issuer.
     */
    serviceEndpoints: string[],
  ): Promise<{ token: string } | Redirect>;

  /**
   * Complete a pending authorization request after redirect.
   *
   * @returns Returns an access token for the requested service endpoints, or `undefined`
   *   if there is no matching pending return. A nonmatch leaves
   *   the request available to finish in another tab.
   * @throws If the matching return denies access or cannot be completed.
   */
  readCallback(
    /**
     * The request ID from the {@link Redirect} returned by `authorize`.
     */
    requestId: string,
  ): Promise<string | undefined>;

  /**
   * Revoke the given access token at the issuer that granted it.
   *
   * @throws If revocation fails.
   */
  revoke(
    /**
     * The endpoint of the issuer that granted the token.
     */
    issuerEndpoint: string,
    /**
     * The access token returned by `authorize` or `readCallback`.
     */
    token: string,
  ): Promise<void>;
}

/**
 * Options for reading a value with {@link StorageBuckets.get}.
 */
export type StorageReadOptions = {
  /**
   * Reject the read with `GraffitiErrorTooLarge` if the value exceeds this many bytes.
   */
  maxBytes?: number;
  /**
   * With `"default"`, a reader accepts a previous download or a cached miss.
   * The previous bytes may still be available after deletion. This mode cannot
   * establish that the key still exists.
   * With `"no-cache"` or when omitted, check with the bucket for the current result.
   * Concurrent reads may share work if each read's cache policy and byte
   * limit are respected. Cache each eligible result individually, including
   * results retrieved together. Eviction is allowed.
   */
  cache?: "default" | "no-cache";
};

/**
 * A storage bucket is a generic key value store.
 *
 * Anyone who knows the bucket's endpoint and a key can {@link get | read}
 * the corresponding value. Writing, deleting and listing keys require
 * an access token from the bucket's {@link getAuthorizationEndpoint | issuer}.
 */
export interface StorageBuckets {
  /**
   * Retrieve the issuer that grants access to a storage bucket.
   *
   * @returns The issuer endpoint to use with {@link AuthorizationIssuers.authorize}.
   * @throws If the bucket's issuer cannot be determined.
   */
  getAuthorizationEndpoint(
    /**
     * The endpoint of the storage bucket.
     */
    endpoint: string,
  ): Promise<string>;

  /**
   * Store a value under a key, replacing any value already stored there.
   *
   * @throws {@link GraffitiErrorUnauthorized} if the access token is invalid.
   * @throws `GraffitiErrorForbidden` if the token does not allow writes to this bucket.
   * @throws `GraffitiErrorTooLarge` if the value exceeds the bucket's size limit.
   */
  put(
    /**
     * The endpoint of the bucket to write to.
     */
    endpoint: string,
    /**
     * The key to store the value under.
     */
    key: string,
    /**
     * The bytes to store.
     */
    value: Uint8Array,
    /**
     * An access token for this bucket.
     */
    token: string,
  ): Promise<void>;

  /**
   * Check whether a key is currently in the bucket. This check only establishes
   * the presence of a value. Use {@link get} to check its contents.
   *
   * @returns True if a value is stored under the key, including an empty byte
   *   string. Returns false only if the bucket confirms the key is absent.
   * @throws If the bucket cannot be checked.
   */
  has(
    /**
     * The endpoint of the bucket to check.
     */
    endpoint: string,
    /**
     * The key to check.
     */
    key: string,
  ): Promise<boolean>;

  /**
   * Read the value stored under a key.
   *
   * @returns The complete byte string stored by {@link put}.
   * @throws `GraffitiErrorNotFound` if the key is absent under the requested
   *   cache policy. An unavailable bucket must report a different error.
   * @throws `GraffitiErrorTooLarge` if the value exceeds
   *   {@link StorageReadOptions.maxBytes | `options.maxBytes`}.
   */
  get(
    /**
     * The endpoint of the bucket to read from.
     */
    endpoint: string,
    /**
     * The key of the value to retrieve.
     */
    key: string,
    /**
     * The size limit and cache policy for this read.
     */
    options?: StorageReadOptions,
  ): Promise<Uint8Array>;

  /**
   * Delete the value stored under a key.
   *
   * @throws {@link GraffitiErrorUnauthorized} if the access token is invalid.
   * @throws `GraffitiErrorForbidden` if the token does not allow deletions from this bucket.
   */
  delete(
    /**
     * The endpoint of the bucket to delete from.
     */
    endpoint: string,
    /**
     * The key of the value to delete.
     */
    key: string,
    /**
     * An access token for this bucket.
     */
    token: string,
  ): Promise<void>;

  /**
   * List the keys in a storage bucket. Use {@link get} to retrieve their values.
   *
   * @yields Each key currently stored in the bucket.
   * @throws {@link GraffitiErrorUnauthorized} if the access token is invalid.
   * @throws `GraffitiErrorForbidden` if the token does not allow listing this bucket's keys.
   */
  export(
    /**
     * The endpoint of the bucket to export.
     */
    endpoint: string,
    /**
     * An access token for this bucket.
     */
    token: string,
  ): AsyncGenerator<{ key: string }>;
}

export interface InboxMessage {
  /**
   * A message-specific ID that is stable within an inbox across
   * {@link Inboxes["query"] | queries } and {@link Inboxes["export"] | exports }.
   * An ID always refers to the same payload within a given inbox.
   */
  messageId: string;
  /**
   * An opaque blob of bytes returned by an inbox on a {@link Inboxes["query"] | query}.
   */
  payload: Uint8Array;
  /**
   * Whether the inbox reported this message as pinned by the reader.
   * This can lag behind a background pin or unpin. A fresh anonymous read
   * reports false. A replay may omit this field because pins can change
   * while the payload stays the same.
   */
  pinnedByMe?: boolean;
}

export interface Inboxes {
  /**
   * Retrieve the issuer that grants access to an inbox.
   *
   * @returns The authorization endpoint to use with {@link AuthorizationIssuers}.
   */
  getAuthorizationEndpoint(
    /** The inbox service's endpoint. */
    endpoint: string,
  ): Promise<string>;

  /**
   * Send a message, indexed by a Graffiti object.
   *
   * Indexes may not retain a message unless it is
   * {@link pin | pinned} by an authorized reader.
   *
   * @returns The message ID assigned by this inbox.
   */
  send(
    /** The endpoint of the receiving inbox. */
    endpoint: string,
    /**
     * A Graffiti object to use as message index.
     * On {@link export}, the object's [channels](https://api.graffiti.garden/interfaces/GraffitiObjectBase.html#channels)
     * are returned to allow for migration between inboxes. Therefore,
     * for inboxes that allow export ("personal inboxes"), callers should
     * transform the channels to recipient-specific aliases that cannot
     * be used to recover the original channels.
     */
    index: GraffitiObjectBase,
    /** The opaque bytes to deliver. */
    payload: Uint8Array,
  ): Promise<string>;

  /**
   * Query for messages sent to the inbox via {@link send}.
   * The query is matched against message indexes. Depending on the inbox
   * implementation, this matching may be lossy, and so inboxes may return
   * false positives. However, inboxes should not miss matches.
   *
   * Resume with the same endpoint and token to receive only new arrivals
   * since the cursor. Refreshing checks for arrivals. Previously returned
   * messages may come from local history even if the inbox has since
   * stopped retaining them.
   *
   * A reader may see different `channels` or `allowed` fields than the index.
   * For example, suppose an object is posted to channels "A" and "B" and someone
   * queries `"channels": { "const": ["A"] }`. This schema will not match against
   * the index object sent to the inbox, however it would match against the
   * masked object eventually returned. Callers should omit such constraints
   * from the inbox query and apply the full schema to the reader's view.
   *
   * @yields Each message with its payload and the reader's pin status when known.
   * @returns A cursor for the next read after the stream is exhausted.
   * @throws If access is denied or the cursor has expired.
   */
  query(
    /** The endpoint of the inbox to search. */
    endpoint: string,
    /**
     * A filter used to match against message indexes or a cursor returned
     * by a previous query call.
     *
     * Queries follow typical Graffiti rules. An object matches if:
     * - query.url = object.url AND query.schema matches object
     * - query.channels ∩ object.channels != ∅ AND query.schema matches object
     */
    query:
      | { url: string; schema: JSONSchema }
      | { channels: string[]; schema: JSONSchema }
      | { cursor: string },
    options?: {
      /**
       * The reader's access token. Omit it for anonymous reads where allowed.
       */
      token?: string;
      /**
       * Check the inbox for new arrivals, even if this query has run before.
       * Defaults to true. Set to false to allow reuse of a completed query,
       * including an empty result. A cache miss still queries the inbox.
       */
      refresh?: boolean;
    },
  ): AsyncGenerator<InboxMessage, { cursor: string }>;

  /**
   * Export all messages currently retained by an inbox.
   * Export is only available to "personal" inboxes.
   *
   * Exports can be resumed, returning only new arrivals.
   *
   * @yields Each message with its channel identifiers and the owner's pin status.
   * @returns A cursor for the next export.
   * @throws If the inbox does not allow export, access is denied or the cursor has expired.
   */
  export(
    /** The inbox to export. */
    endpoint: string,
    /** The owner's access token. */
    token: string,
    /** A cursor returned by a previous export, if continuing one. */
    cursor?: string,
  ): AsyncGenerator<Required<InboxMessage> & { channels: string[] }, { cursor: string }>;

  /**
   * Ask the inbox to keep a message available on this account's behalf.
   * Resolves once the request is recorded locally. The inbox implementation
   * applies it in the background and retries temporary failures. If local
   * storage is unavailable, the request lasts only as long as this client.
   * Retention is best effort. The message may already have expired.
   *
   * Repeated requests have the same effect as one. A subsequent unpin
   * supersedes a pending pin for the same message and account.
   */
  pin(
    /** The endpoint of the inbox containing the message. */
    endpoint: string,
    /** The ID of the message to pin. */
    messageId: string,
    /** The reader's access token. */
    token: string,
  ): Promise<void>;

  /**
   * Release this account's pin on a message. Other accounts' pins
   * on the message are unaffected.
   * Like {@link pin}, this records a request locally for best-effort
   * background delivery. Unpinning a missing pin has no effect.
   * The message can remain available after it is unpinned.
   */
  unpin(
    /** The endpoint of the inbox containing the message. */
    endpoint: string,
    /** The ID of the message to unpin. */
    messageId: string,
    /** The reader's access token. */
    token: string,
  ): Promise<void>;
}

export class GraffitiErrorUnauthorized extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GraffitiErrorUnauthorized";
    Object.setPrototypeOf(this, GraffitiErrorUnauthorized.prototype);
  }
}
