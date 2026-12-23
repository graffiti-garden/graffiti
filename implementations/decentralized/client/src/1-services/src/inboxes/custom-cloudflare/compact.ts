import { array, boolean, custom, object, pipe, string, transform } from "zod/mini";
import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { encode } from "@ipld/dag-cbor";

const MAX_VALUE_BYTES = 1024;
export const PARTIAL_INDEX_FLAG = "$partial";
const marker = { [PARTIAL_INDEX_FLAG]: true };
const partialLimit = MAX_VALUE_BYTES - encode(marker).length;

/** Keep the whole value if it fits. Otherwise index only complete fields. */
export async function indexValue(value: object) {
  const fields = Object.entries(value);
  const kept: [string, unknown][] = [];
  let complete = true;

  // A CBOR map header has the same width as its field count.
  let size = encode(fields.length).length;
  for (const [name, field] of fields) {
    // Skip long strings before encoding them. The encoder checks the size
    // of Blobs before reading them, even when nested inside another field.
    if (name.length > MAX_VALUE_BYTES ||
        (typeof field === "string" && field.length > MAX_VALUE_BYTES)) {
      complete = false;
      continue;
    }
    const bytes = await graffitiToCBOR({ [name]: field }, { maxBytes: MAX_VALUE_BYTES })
      .catch(() => undefined);
    if (!bytes) {
      complete = false;
      continue;
    }

    size += bytes.length - 1; // Exclude the single-field map header.
    if (size > MAX_VALUE_BYTES) {
      complete = false;
      break;
    }
    // Only the partial index needs room for the marker.
    if (size <= partialLimit) kept.push([name, field]);
  }
  return complete ? value : { ...Object.fromEntries(kept), ...marker };
}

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
