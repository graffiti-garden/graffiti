import type { GraffitiObject, JSONSchema } from "@graffiti-garden/api";
import type { DIDDocument } from "did-resolver";
import {
  type infer as infer_,
  instanceof as instanceof_,
  intersection,
  nullable,
  object,
  optional,
  string,
  undefined as undefined_,
  union,
} from "zod/mini";

export interface Authorization {
  readonly eventTarget: EventTarget;
  readonly completingLoginId?: string;
  login(
    authorizationEndpoint: string,
    loginId: string,
    serviceEndpoints: string[],
    navigation: "assign" | "replace",
  ): Promise<void>;
  endLogin(loginId: string): void;
  logout(authorizationEndpoint: string, token: string): Promise<void>;
}

export const LoginEventDetailSchema = intersection(
  object({
    loginId: string(),
  }),
  union([
    object({ token: string(), error: optional(undefined_()) }),
    object({ error: instanceof_(Error) }),
  ]),
);

export const InitializedEventDetailSchema = optional(
  nullable(
    object({
      error: optional(instanceof_(Error)),
    }),
  ),
);

export type LoginEvent = CustomEvent<infer_<typeof LoginEventDetailSchema>>;
export type InitializedEvent = CustomEvent<
  infer_<typeof InitializedEventDetailSchema>
>;

export interface DecentralizedIdentifiers {
  resolve(did: string): Promise<DIDDocument>;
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

export type InboxQuery = { tags: Uint8Array[]; schema: JSONSchema } | { cursor: string };

export interface InboxMessageBody {
  tags: Uint8Array[];
  object: GraffitiObject<{}>;
  payload: Uint8Array;
}

export interface InboxMessage<Schema extends JSONSchema = {}> {
  messageId: string;
  body: InboxMessageBody & { object: GraffitiObject<Schema> };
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
  send(endpoint: string, message: InboxMessageBody): Promise<string>;
  pin(endpoint: string, ids: string[], token: string): Promise<void>;
  unpin(endpoint: string, ids: string[], token: string): Promise<void>;
}

export interface SharedInbox extends Inbox {
  query(endpoint: string, query: InboxQuery, token?: string | null, signal?: AbortSignal): Promise<InboxPage>;
}

export interface PersonalInbox extends Inbox {
  query(endpoint: string, query: InboxQuery, token: string, signal?: AbortSignal): Promise<InboxPage>;
  export(endpoint: string, token: string, cursor?: string, signal?: AbortSignal): Promise<InboxPage>;
}

export class GraffitiErrorUnauthorized extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GraffitiErrorUnauthorized";
    Object.setPrototypeOf(this, GraffitiErrorUnauthorized.prototype);
  }
}
