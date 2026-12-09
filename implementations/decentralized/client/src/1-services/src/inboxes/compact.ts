import { byteArraysToBlobs } from "@graffiti-garden/api/utilities";
import { array, boolean, custom, looseObject, nullable, object, optional, overwrite, pipe, strictObject, string, transform, url } from "zod/mini";
import type { InboxMessage, InboxMessageBody } from "../../index.js";

// Cloudflare responses, existing discovery caches and verification digests share this CBOR format.
export function compactMessage({ tags, object, payload }: InboxMessageBody) {
  return { t: tags, o: object, m: payload };
}

export function compactInboxMessage({ messageId, body, pinnedByMe }: InboxMessage) {
  return { id: messageId, m: compactMessage(body), ...(pinnedByMe === undefined ? {} : { p: pinnedByMe }) };
}

const bytes = custom<Uint8Array>((value): value is Uint8Array => value instanceof Uint8Array);
const message = strictObject({
  t: array(bytes),
  o: strictObject({
    value: looseObject({}).check(overwrite(byteArraysToBlobs)),
    channels: array(string()),
    allowed: optional(nullable(array(url()))),
    url: url(),
    actor: url(),
  }),
  m: bytes,
});

export const CompactInboxMessageSchema = pipe(
  object({ id: string(), m: message, p: optional(boolean()) }),
  transform(({ id, m, p }) => ({
    messageId: id,
    body: { tags: m.t, object: m.o, payload: m.m },
    ...(p === undefined ? {} : { pinnedByMe: p }),
  })),
);
