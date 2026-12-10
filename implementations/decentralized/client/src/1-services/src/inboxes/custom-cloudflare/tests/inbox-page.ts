import { compactMessage, type IndexedMessage } from "../compact.js";
import { encode as dagCborEncode } from "@ipld/dag-cbor";
import type { InboxMessage } from "../../../../index.js";

export const inboxUrl = "https://example.test/inbox";
const indexed = {
  messageId: "message-1",
  body: {
    tags: [new Uint8Array([1])],
    object: {
      url: "https://example.test/object",
      actor: "did:example:author",
      channels: ["test"],
      value: {},
    },
    payload: new Uint8Array([2]),
  },
};

export const message = {
  messageId: indexed.messageId,
  body: { tags: indexed.body.tags, payload: indexed.body.payload },
};

export type IndexedInboxMessage = { messageId: string; body: IndexedMessage; pinnedByMe?: boolean };
export function compactInboxMessage({ messageId, body, pinnedByMe }: IndexedInboxMessage) {
  return { id: messageId, m: compactMessage(body), ...(pinnedByMe === undefined ? {} : { p: pinnedByMe }) };
}

export function cborResponse(value: unknown) {
  return new Response(new Uint8Array(dagCborEncode(value)).slice(), {
    headers: { "Content-Type": "application/cbor" },
  });
}

export function queryPage(results: InboxMessage[], cursor: string, hasMore = false) {
  return cborResponse({ results: results.map(entry => compactInboxMessage({ ...entry, body: { ...entry.body, object: indexed.body.object } })), hasMore, cursor });
}
