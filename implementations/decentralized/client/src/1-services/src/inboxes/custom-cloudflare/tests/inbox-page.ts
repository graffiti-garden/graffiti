import { encode as dagCborEncode } from "@ipld/dag-cbor";
import type { InboxMessageBase } from "../../../../index.js";

export const inboxUrl = "https://example.test/inbox";
export const message = {
  id: "message-1",
  m: {
    t: [new Uint8Array([1])],
    o: {
      url: "https://example.test/object",
      actor: "did:example:author",
      channels: ["test"],
      value: {},
    },
    m: new Uint8Array([2]),
  },
};

export function cborResponse(value: unknown) {
  return new Response(new Uint8Array(dagCborEncode(value)).slice(), {
    headers: { "Content-Type": "application/cbor" },
  });
}

export function queryPage<T extends InboxMessageBase>(results: T[], cursor: string, hasMore = false) {
  return cborResponse({ results, hasMore, cursor });
}
