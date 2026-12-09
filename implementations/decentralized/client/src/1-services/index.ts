import type { GraffitiObject, JSONSchema } from "@graffiti-garden/api";
import { byteArraysToBlobs } from "@graffiti-garden/api/utilities";
import type { DIDDocument } from "did-resolver";
import {
  array,
  boolean,
  custom,
  type infer as infer_,
  instanceof as instanceof_,
  intersection,
  looseObject,
  nullable,
  object,
  optional,
  overwrite,
  strictObject,
  string,
  undefined as undefined_,
  union,
  url,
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

export interface InboxPage {
  results: InboxMessageBase[];
  hasMore: boolean;
  cursor: string;
  waitTil?: number;
}

interface Inbox {
  getAuthorizationEndpoint(endpoint: string): Promise<string>;
  send(endpoint: string, message: Message<{}>): Promise<string>;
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

const GraffitiObjectSchema = strictObject({
  // Only object values expose CBOR byte strings as Blobs. Tags and metadata keep their bytes.
  value: looseObject({}).check(overwrite(byteArraysToBlobs)),
  channels: array(string()),
  allowed: optional(nullable(array(url()))),
  url: url(),
  actor: url(),
});
export const Uint8ArraySchema = custom<Uint8Array>(
  (v): v is Uint8Array => v instanceof Uint8Array,
);
export const TagsSchema = array(Uint8ArraySchema);

export const MESSAGE_TAGS_KEY = "t";
export const MESSAGE_OBJECT_KEY = "o";
export const MESSAGE_METADATA_KEY = "m";
export const MessageBaseSchema = strictObject({
  [MESSAGE_TAGS_KEY]: TagsSchema,
  [MESSAGE_OBJECT_KEY]: GraffitiObjectSchema,
  [MESSAGE_METADATA_KEY]: Uint8ArraySchema,
});
type MessageBase = infer_<typeof MessageBaseSchema>;

export const INBOX_MESSAGE_ID_KEY = "id";
export const INBOX_MESSAGE_MESSAGE_KEY = "m";
export const PINNED_BY_ME_KEY = "p";
export const InboxMessageBaseSchema = object({
  [INBOX_MESSAGE_ID_KEY]: string(),
  [INBOX_MESSAGE_MESSAGE_KEY]: MessageBaseSchema,
  // A response hint for the current account; omitted from cached announcements.
  [PINNED_BY_ME_KEY]: optional(boolean()),
});
export type InboxMessageBase = infer_<typeof InboxMessageBaseSchema>;

export type Message<Schema extends JSONSchema> = MessageBase & {
  [MESSAGE_OBJECT_KEY]: GraffitiObject<Schema>;
};
export type InboxMessage<Schema extends JSONSchema> = InboxMessageBase & {
  [INBOX_MESSAGE_MESSAGE_KEY]: {
    [MESSAGE_OBJECT_KEY]: GraffitiObject<Schema>;
  };
};

export class GraffitiErrorUnauthorized extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GraffitiErrorUnauthorized";
    Object.setPrototypeOf(this, GraffitiErrorUnauthorized.prototype);
  }
}
