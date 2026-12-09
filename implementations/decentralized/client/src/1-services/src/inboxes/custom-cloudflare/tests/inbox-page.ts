import { compactInboxMessage } from "../../compact.js";
import { encode as dagCborEncode } from "@ipld/dag-cbor";
import type { InboxMessage } from "../../../../index.js";

export const inboxUrl = "https://example.test/inbox";
export const message = {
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

export function cborResponse(value: unknown) {
  return new Response(new Uint8Array(dagCborEncode(value)).slice(), {
    headers: { "Content-Type": "application/cbor" },
  });
}

export function queryPage(results: InboxMessage[], cursor: string, hasMore = false) {
  return cborResponse({ results: results.map(compactInboxMessage), hasMore, cursor });
}
