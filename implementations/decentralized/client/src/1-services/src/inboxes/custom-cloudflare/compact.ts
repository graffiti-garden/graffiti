import { array, boolean, custom, object, optional, pipe, string, transform } from "zod/mini";
import type { GraffitiObject } from "@graffiti-garden/api";
import type { InboxMessageBody } from "../../../index.js";

// The deployed Cloudflare worker indexes and returns a complete masked object.
export type IndexedMessage = InboxMessageBody & { object: GraffitiObject<{}> };
export function compactMessage({ tags, object, payload }: IndexedMessage) {
  return { t: tags, o: object, m: payload };
}

const bytes = custom<Uint8Array>((value): value is Uint8Array => value instanceof Uint8Array);
export const CloudflareInboxMessageSchema = pipe(
  object({
    id: string(),
    m: object({ t: array(bytes), m: bytes }),
    p: optional(boolean()),
  }),
  transform(({ id, m, p }) => ({
    messageId: id,
    body: { tags: m.t, payload: m.m },
    ...(p === undefined ? {} : { pinnedByMe: p }),
  })),
);
