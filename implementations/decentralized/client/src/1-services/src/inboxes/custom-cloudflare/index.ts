import type { GraffitiObject } from "@graffiti-garden/api";
import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { compactMessage, CloudflareInboxMessageSchema } from "./compact.js";
import type { InboxQuery, InboxMessageBody, PersonalInbox, SharedInbox } from "../../../index.js";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { getAuthorizationEndpoint, fetchWithErrorHandling, verifyHTTPSEndpoint } from "../../common/custom-cloudflare/http.js";
import { array, boolean, strictObject, string } from "zod/mini";

// Keep the deadline active through the response body. Query history and locks
// are handled by the caller; this client has no persistent state.
const INBOX_REQUEST_TIMEOUT_MS = 30_000;

export class Inboxes implements SharedInbox, PersonalInbox {
  getAuthorizationEndpoint = getAuthorizationEndpoint;

  async send(inboxUrl: string, index: GraffitiObject<{}>, { tags, payload }: InboxMessageBody): Promise<string> {
    verifyHTTPSEndpoint(inboxUrl);
    const url = `${inboxUrl}/send`;

    const response = await fetchWithErrorHandling(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/cbor",
      },
      body: await graffitiToCBOR({ m: compactMessage({ object: index, tags, payload }) }),
    });

    const cbor = dagCborDecode(await response.arrayBuffer());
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
    query: InboxQuery,
    inboxToken?: string | null,
    signal?: AbortSignal,
  ) {
    return this.fetchPage(inboxUrl, "query", query, inboxToken, signal);
  }

  export(
    inboxUrl: string,
    inboxToken: string,
    cursor?: string,
    signal?: AbortSignal,
  ) {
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

    const decoded = dagCborDecode(await response.arrayBuffer());
    const page = MessageResultSchema.parse(decoded);
    return { ...page, waitTil };
  }
}

const SendResponseSchema = strictObject({ id: string() });

export const MessageResultSchema = strictObject({
  results: array(CloudflareInboxMessageSchema),
  hasMore: boolean(),
  cursor: string(),
});
