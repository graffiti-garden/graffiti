import { GraffitiErrorCursorExpired, GraffitiErrorForbidden, type JSONSchema, type GraffitiObject } from "@graffiti-garden/api";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { emptyInboxRoutes, readInboxRoute, type InboxRoute } from "./inbox-routes";
import { isSharedCursor, sharedQuery } from "./shared-inbox/pages";
import { sharedIdPrefix, sendSharedProjection, setSharedPins } from "./shared-inbox/transport";
import { getAuthorizationEndpoint, fetchWithErrorHandling, verifyHTTPSEndpoint } from "./utilities";
import {
  type infer as infer_,
  string,
  url,
  array,
  optional,
  nullable,
  strictObject,
  looseObject,
  custom,
  object,
  boolean,
} from "zod/mini";

// Keep the deadline active through the response body. Query history and locks
// are handled by the caller; this client has no persistent state.
const INBOX_REQUEST_TIMEOUT_MS = 30_000;
const hostedShared = (endpoint: string) => new URL(endpoint).pathname.replace(/\/$/, "") === "/i/shared";

export class Inboxes {
  getAuthorizationEndpoint = getAuthorizationEndpoint;

  async send(inboxUrl: string, message: Message<{}>, route?: InboxRoute): Promise<string> {
    verifyHTTPSEndpoint(inboxUrl);
    route ??= message.t.length === 1 ? readInboxRoute(message.t[0]) : undefined;
    if (route) return sendSharedProjection(inboxUrl, route, message);
    if (hostedShared(inboxUrl)) throw new Error("Shared inbox send requires a channel or URL");
    const url = `${inboxUrl}/send`;

    const response = await fetchWithErrorHandling(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/cbor",
      },
      body: new Uint8Array(dagCborEncode({ m: message })),
    });

    const blob = await response.blob();
    const cbor = dagCborDecode(await blob.arrayBuffer());
    const parsed = SendResponseSchema.parse(cbor);
    return parsed.id;
  }

  async pin(inboxUrl: string, ids: string[], inboxToken: string): Promise<void> {
    await this.updatePins(inboxUrl, "pin", ids, inboxToken);
  }

  async unpin(inboxUrl: string, ids: string[], inboxToken: string): Promise<void> {
    await this.updatePins(inboxUrl, "unpin", ids, inboxToken);
  }

  private async updatePins(inboxUrl: string, operation: "pin" | "unpin", ids: string[], inboxToken: string) {
    verifyHTTPSEndpoint(inboxUrl);
    const unique = [...new Set(ids)];
    const shared = unique.filter(id => id.startsWith(sharedIdPrefix));
    if (shared.length) {
      if (shared.length !== unique.length) throw new Error("Mixed inbox message ID formats");
      return setSharedPins(inboxUrl, shared, inboxToken, operation === "pin");
    }
    if (unique.length && hostedShared(inboxUrl)) throw new Error("Unknown shared inbox message ID format");
    for (let i = 0; i < unique.length; i += 100) {
      await fetchWithErrorHandling(`${inboxUrl}/${operation}`, {
        method: "POST",
        headers: { "Content-Type": "application/cbor", Authorization: `Bearer ${inboxToken}` },
        body: dagCborEncode({ ids: unique.slice(i, i + 100) }).slice(),
        signal: AbortSignal.timeout(INBOX_REQUEST_TIMEOUT_MS),
      });
    }
  }

  query(
    inboxUrl: string,
    query: { tags: Uint8Array[]; schema: JSONSchema } | { cursor: string },
    inboxToken?: string | null,
    signal?: AbortSignal,
  ) {
    verifyHTTPSEndpoint(inboxUrl);
    if ("cursor" in query) {
      if (isSharedCursor(query.cursor)) return sharedQuery(inboxUrl, query, signal);
      if (hostedShared(inboxUrl) || query.cursor.startsWith("graffiti.shared.")) throw new GraffitiErrorCursorExpired("Unknown shared inbox cursor");
    } else {
      if (emptyInboxRoutes(query.tags)) return sharedQuery(inboxUrl, { routes: [], schema: query.schema }, signal);
      const routes = query.tags.map(readInboxRoute);
      if (hostedShared(inboxUrl) || routes.some(route => route !== undefined)) {
        if (!routes.every(route => route !== undefined)) throw new Error("Mixed inbox query tag formats");
        return sharedQuery(inboxUrl, { routes, schema: query.schema }, signal);
      }
    }
    return this.fetchPage(inboxUrl, "query", query, inboxToken, signal);
  }

  export(
    inboxUrl: string,
    inboxToken: string,
    cursor?: string,
    signal?: AbortSignal,
  ) {
    if (hostedShared(inboxUrl)) throw new GraffitiErrorForbidden("Cannot export the shared inbox");
    return this.fetchPage(inboxUrl, "export", cursor === undefined ? {} : { cursor }, inboxToken, signal);
  }

  private async fetchPage(
    inboxUrl: string,
    type: "query" | "export",
    body: object,
    inboxToken?: string | null,
    signal?: AbortSignal,
  ) {
    verifyHTTPSEndpoint(inboxUrl);
    // Keep the deadline active while the response body is being read, too.
    const timeout = AbortSignal.timeout(INBOX_REQUEST_TIMEOUT_MS);
    const response = await fetchWithErrorHandling(
      `${inboxUrl}/${type}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/cbor",
          ...(inboxToken
            ? { Authorization: `Bearer ${inboxToken}` }
            : {}),
        },
        body: new Uint8Array(dagCborEncode(body)),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      },
    );
    const retryAfterHeader = response.headers.get("Retry-After");
    const retryAfter = retryAfterHeader
      ? parseInt(retryAfterHeader)
      : undefined;

    const waitTil =
      retryAfter && Number.isFinite(retryAfter)
        ? Date.now() + retryAfter * 1000
        : undefined;

    const decoded = dagCborDecode(new Uint8Array(await response.arrayBuffer()));
    return { ...MessageResultSchema.parse(decoded), waitTil };
  }
}

const GraffitiObjectSchema = strictObject({
  value: looseObject({}),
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

export const SendResponseSchema = strictObject({ id: string() });

export const MessageResultSchema = strictObject({
  results: array(InboxMessageBaseSchema),
  hasMore: boolean(),
  cursor: string(),
});
