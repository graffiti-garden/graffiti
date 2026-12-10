import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { decode, encode } from "@ipld/dag-cbor";
import { array, custom, int, nonnegative, nullable, optional, strictObject, string } from "zod/mini";

const bytes = custom<Uint8Array>(v => v instanceof Uint8Array);
const Reference = strictObject({
  objectUrl: string(),
  metadata: bytes,
  channels: optional(array(string())),
  allowed: optional(nullable(array(string()))),
  size: optional(int().check(nonnegative())),
});

export function readReference(payload: Uint8Array) {
  return Reference.parse(decode(payload));
}

// The bucket contains attestations, not the names they attest to. Keep only
// the names visible to this reader in the reference.
export function referencePayload(index: GraffitiObjectBase, metadata: Uint8Array, size?: number) {
  return encode({
    objectUrl: index.url, metadata, ...(index.channels.length ? { channels: index.channels } : {}),
    ...(index.allowed === undefined ? {} : { allowed: index.allowed }),
    ...(size === undefined ? {} : { size }),
  });
}
