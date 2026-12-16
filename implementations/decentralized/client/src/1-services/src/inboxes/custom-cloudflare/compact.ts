import { array, boolean, custom, object, pipe, string, transform } from "zod/mini";
import type { GraffitiObjectBase } from "@graffiti-garden/api";

// The Cloudflare worker indexes the object separately from its opaque payload.
export type IndexedMessage = {
  object: GraffitiObjectBase;
  tags: Uint8Array[];
  payload: Uint8Array;
};
export function compactMessage({ tags, object, payload }: IndexedMessage) {
  return { t: tags, o: object, m: payload };
}

const bytes = custom<Uint8Array>((value): value is Uint8Array => value instanceof Uint8Array);

export const CloudflareInboxMessageSchema = pipe(
  object({
    id: string(),
    m: object({ m: bytes }),
    p: boolean(),
  }),
  transform(({ id, m, p }) => ({
    messageId: id,
    payload: m.m,
    pinnedByMe: p,
  })),
);

// The protocol has already masked personal channels. Preserve the identifiers
// in the lookup keys so the owner can export them without the indexed object.
// URLs start with their scheme and shared channel keys start with a zero byte.
const personalChannelPrefix = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function personalChannelTag(channel: string) {
  return encoder.encode(String.fromCharCode(personalChannelPrefix) + channel);
}

export const CloudflareExportSchema = pipe(
  object({
    id: string(),
    p: boolean(),
    m: object({ t: array(bytes), m: bytes }),
  }),
  transform(({ id, m, p }) => ({
    messageId: id,
    payload: m.m,
    pinnedByMe: p,
    channels: m.t
      .filter((tag) => tag[0] === personalChannelPrefix)
      .map((tag) => decoder.decode(tag.subarray(1))),
  })),
);
