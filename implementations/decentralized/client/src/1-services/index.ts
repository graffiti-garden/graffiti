import type { GraffitiObject, GraffitiObjectBase, JSONSchema } from "@graffiti-garden/api";
import type { DIDDocument } from "did-resolver";

export interface DecentralizedIdentifiers {
  /**
   * Resolve a [decentralized identifier (DID)](https://www.w3.org/TR/did-1.0/) into
   * its [DID document](https://www.w3.org/TR/did-1.0/#dfn-did-documents).
   *
   * To limit DID lookups, cached results may be returned for up to an hour.
   *
   * @returns Returns the [DID document](https://www.w3.org/TR/did-1.0/#dfn-did-documents)
   *   associated with the DID.
   * @throws If the DID method is unrecognized. The DID method is embedded within the
   *   DID such as "did:my-method:".
   * @throws If a document corresponding to the DID cannot be found.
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
 * user can technically sign up for various component services ({@link StorageBuckets | bucket},
 * {@link PersonalInbox | inbox}) and wire them into a {@link DecentralizedIdentifiers | DID}, which they manage themselves (including the
 * DID's rotation key). While this management is supported for power users, most
 * users are expected to use an account provider to glue these pieces together and manage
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
   * After returning from the provider, complete the creation or selection
   * using the request ID returned by create or choose.
   *
   * @returns The account's [decentralized identifier](https://www.w3.org/TR/did-1.0/).
   * @throws If the return is missing, expired, already used, or unsuccessful.
   */
  readCallback(
    /**
     * The request ID from the {@link Redirect} returned by `create` or `choose`.
     */
    requestId: string,
  ): Promise<string>;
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
   * After returning from the issuer, complete the grant using the request ID
   * returned by authorize.
   *
   * @returns An access token for the requested service endpoints.
   * @throws If the return is missing, expired, already used, or access was denied.
   */
  readCallback(
    /**
     * The request ID from the {@link Redirect} returned by `authorize`.
     */
    requestId: string,
  ): Promise<string>;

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

export type StorageReadOptions = {
  maxBytes?: number;
  cache?: "default" | "no-cache";
};

export interface StorageBuckets {
  getAuthorizationEndpoint(endpoint: string): Promise<string>;
  put(endpoint: string, key: string, value: Uint8Array, token: string): Promise<void>;
  get(endpoint: string, key: string, options?: StorageReadOptions): Promise<Uint8Array>;
  delete(endpoint: string, key: string, token: string): Promise<void>;
  export(endpoint: string, token: string): AsyncGenerator<{ key: string }>;
}

export type InboxQuery = { url: string; schema: JSONSchema } | { channels: string[]; schema: JSONSchema };

export interface InboxMessage {
  messageId: string;
  payload: Uint8Array;
  /** Whether the querying account has pinned this message, when known. */
  pinnedByMe?: boolean;
}

export interface InboxPage {
  results: InboxMessage[];
  hasMore: boolean;
  cursor: string;
  waitTil?: number;
}

interface Inbox {
  getAuthorizationEndpoint(endpoint: string): Promise<string>;
  send(endpoint: string, index: GraffitiObjectBase, payload: Uint8Array): Promise<string>;
  pin(endpoint: string, ids: string[], token: string): Promise<void>;
  unpin(endpoint: string, ids: string[], token: string): Promise<void>;
}

export interface SharedInbox extends Inbox {
  query(endpoint: string, query: InboxQuery | { cursor: string }, token?: string | null, signal?: AbortSignal): Promise<InboxPage>;
}

export interface PersonalInbox extends Inbox {
  query(endpoint: string, query: InboxQuery | { cursor: string }, token: string, signal?: AbortSignal): Promise<InboxPage>;
  export(endpoint: string, token: string, cursor?: string, signal?: AbortSignal): Promise<InboxPage>;
}

export class GraffitiErrorUnauthorized extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GraffitiErrorUnauthorized";
    Object.setPrototypeOf(this, GraffitiErrorUnauthorized.prototype);
  }
}
