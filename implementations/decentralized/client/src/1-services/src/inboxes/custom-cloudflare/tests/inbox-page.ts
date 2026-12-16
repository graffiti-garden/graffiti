import { compactMessage } from "../compact.js";
import { encode as dagCborEncode } from "@ipld/dag-cbor";
import type { InboxMessage } from "../../../../index.js";

export const inboxUrl = "https://example.test/inbox";
const object = {
  url: "https://example.test/object",
  actor: "did:example:author",
  channels: ["test"],
  value: {},
};

export const message: InboxMessage = {
  messageId: "message-1",
  payload: new Uint8Array([2]),
  pinnedByMe: false,
};

export function cborResponse(value: unknown) {
  return new Response(new Uint8Array(dagCborEncode(value)).slice(), {
    headers: { "Content-Type": "application/cbor" },
  });
}

export function queryPage(results: InboxMessage[], cursor: string, hasMore = false) {
  return cborResponse({
    results: results.map(({ messageId, payload, pinnedByMe }) => ({
      id: messageId,
      m: compactMessage({ object, tags: [], payload }),
      p: pinnedByMe,
    })),
    hasMore,
    cursor,
  });
}
