import { PinBatches } from "./pin-batches.js";
import { transformSchema } from "../../../../0-shared/schema.js";
import { supportsField } from "./schema.js";
import { getPublicKeyAsync } from "@noble/ed25519";
import { sha256 } from "@noble/hashes/webcrypto.js";
import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import {
  compactMessage,
  CloudflareInboxMessageSchema,
  CloudflareExportSchema,
  personalChannelTag,
} from "./compact.js";
import { GraffitiErrorCursorExpired, type GraffitiObjectBase, type JSONSchema } from "@graffiti-garden/api";
import type {
  InboxMessage,
  Inboxes as InboxService,
} from "../../../index.js";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import {
  getAuthorizationEndpoint,
  fetchWithErrorHandling,
  writeWithRetry,
  verifyHTTPSEndpoint,
} from "../../common/custom-cloudflare/http.js";
import { array, boolean, number, strictObject, string } from "zod/mini";

// Keep the deadline active through the response body. Query history and locks
// are handled by the caller; this client has no persistent state.
const INBOX_REQUEST_TIMEOUT_MS = 30_000;

// Shared inboxes still receive channel names, so keep their one-way lookup keys.
async function sharedChannelTag(channel: string): Promise<Uint8Array> {
  const seed = await sha256(new TextEncoder().encode(channel));
  return Uint8Array.of(0, ...(await getPublicKeyAsync(seed)));
}

async function channelTags(inboxUrl: string, channels: string[]) {
  // Cloudflare assigns personal inboxes a 32-byte base64url ID under /i/.
  const unique = [...new Set(channels)];
  if (/\/i\/[A-Za-z0-9_-]{43}$/.test(new URL(inboxUrl).pathname))
    return unique.map(personalChannelTag);
  return Promise.all(unique.map(sharedChannelTag));
}

const SendResponseSchema = strictObject({ id: string() });

export const MessageResultSchema = strictObject({
  results: array(CloudflareInboxMessageSchema),
  hasMore: boolean(),
  cursor: string(),
});

const ExportResultSchema = strictObject({
  results: array(CloudflareExportSchema),
  hasMore: boolean(),
  cursor: string(),
});

// A completed HTTP read can have a Retry-After deadline. Keep it with the
// opaque cursor so a different tab or a fresh instance can resume safely.
const DelayedCursor = strictObject({ cursor: string(), waitTil: number() });

/**
 * Cloudflare HTTP transport. Its pin calls report the remote outcome to
 * the inbox service, which owns local persistence and retries.
 */
export class Inboxes implements Omit<InboxService, "getMessage"> {
  getAuthorizationEndpoint = getAuthorizationEndpoint;

  async send(inboxUrl: string, index: GraffitiObjectBase, payload: Uint8Array): Promise<string> {
    verifyHTTPSEndpoint(inboxUrl);
    const url = `${inboxUrl}/send`;
    const tags = [
      new TextEncoder().encode(index.url),
      ...(await channelTags(inboxUrl, index.channels)),
    ];
    // Channels are searchable by their lookup keys. The opaque payload carries
    // whichever channel names the sender wants the recipient to see.
    const object = { ...index, channels: [] };

    const response = await writeWithRetry(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/cbor",
      },
      body: await graffitiToCBOR({ m: compactMessage({ object, tags, payload }) }),
    });

    const cbor = dagCborDecode(await response.arrayBuffer());
    const parsed = SendResponseSchema.parse(cbor);
    return parsed.id;
  }

  private readonly pins = new PinBatches(INBOX_REQUEST_TIMEOUT_MS);

  pin(endpoint: string, messageId: string, token: string): Promise<void> {
    return this.pins.update("pin", endpoint, messageId, token);
  }

  unpin(endpoint: string, messageId: string, token: string): Promise<void> {
    return this.pins.update("unpin", endpoint, messageId, token);
  }

  private async *stream<T extends InboxMessage>(
    inboxUrl: string,
    type: "query" | "export",
    schema: { parse(value: unknown): { results: T[]; hasMore: boolean; cursor: string } },
    body: { cursor?: string; tags?: Uint8Array[]; schema?: JSONSchema },
    token?: string,
  ): AsyncGenerator<T, { cursor: string }> {
    verifyHTTPSEndpoint(inboxUrl);
    if (body.cursor?.startsWith("{")) {
      try {
        const { cursor, waitTil } = DelayedCursor.parse(JSON.parse(body.cursor));
        // A timer may wake just before the server will accept this cursor.
        while (Date.now() < waitTil) {
          const delay = waitTil - Date.now();
          if (delay > INBOX_REQUEST_TIMEOUT_MS) throw new Error("Invalid retry deadline");
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        body = { cursor };
      } catch {
        throw new GraffitiErrorCursorExpired("Invalid inbox cursor");
      }
    }

    const controller = new AbortController();
    const fetchPage = async (request: object) => {
      const response = await fetchWithErrorHandling(`${inboxUrl}/${type}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/cbor",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: new Uint8Array(dagCborEncode(request)),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(INBOX_REQUEST_TIMEOUT_MS)]),
      });
      const retry = Number(response.headers.get("Retry-After"));
      const page = schema.parse(dagCborDecode(await response.arrayBuffer()));
      const cursor =
        !page.hasMore && Number.isFinite(retry) && retry > 0
          ? JSON.stringify({ cursor: page.cursor, waitTil: Date.now() + retry * 1000 })
          : page.cursor;
      return { ...page, cursor };
    };

    try {
      let page = await fetchPage(body);
      while (true) {
        // Prefetch one page during verification. Closing the stream cancels it.
        const next = page.hasMore
          ? fetchPage({ cursor: page.cursor }).catch((error: unknown) => ({ error }))
          : undefined;
        yield* page.results;
        if (!next) return { cursor: page.cursor };
        const result = await next;
        if ("error" in result) throw result.error;
        page = result;
      }
    } finally {
      controller.abort();
    }
  }

  async *query(
    inboxUrl: string,
    query: Parameters<InboxService["query"]>[1],
    { token }: Parameters<InboxService["query"]>[2] = {},
  ): AsyncGenerator<InboxMessage, { cursor: string }> {
    const body =
      "cursor" in query
        ? query
        : {
            tags:
              "url" in query
                ? [new TextEncoder().encode(query.url)]
                : await channelTags(inboxUrl, query.channels),
            // The worker stores channel lookup keys separately from the index.
            schema: transformSchema(query.schema, supportsField).schema,
          };
    return yield* this.stream(inboxUrl, "query", MessageResultSchema, body, token);
  }

  export(
    inboxUrl: string,
    token: string,
    cursor?: string,
  ): AsyncGenerator<Required<InboxMessage> & { channels: string[] }, { cursor: string }> {
    return this.stream(
      inboxUrl,
      "export",
      ExportResultSchema,
      cursor === undefined ? {} : { cursor },
      token,
    );
  }
}
