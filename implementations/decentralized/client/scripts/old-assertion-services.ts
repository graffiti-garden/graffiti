// The migration reads the old HTTP dialect even when the installed services write
// a newer format. Only this one-shot tool imports these readers.
import { decode, encode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import * as z from "zod/mini";

const bytes = z.custom<Uint8Array>(input => input instanceof Uint8Array);
const oldPage = z.object({
  cursor: z.string(), hasMore: z.boolean(),
  results: z.array(z.object({
    m: z.strictObject({
      t: z.array(bytes), m: bytes, o: z.strictObject({
        actor: z.url(), url: z.url(), value: z.looseObject({}), channels: z.array(z.string()),
        allowed: z.optional(z.nullable(z.array(z.string()))),
      }),
    }),
  })),
});

export async function exportOldInbox(endpoint: string, token: string, cursor?: string) {
  const response = await fetch(endpoint + "/export", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/cbor" },
    body: encode(cursor === undefined ? {} : { cursor }).slice(),
    redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error("Old personal inbox export returned HTTP " + response.status);
  return oldPage.parse(decode(new Uint8Array(await response.arrayBuffer())));
}

export async function readOldRecord(endpoint: string, key: string, maxBytes: number) {
  const response = await fetch(endpoint + "/value/" + encodeURIComponent(key), {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) throw new GraffitiErrorNotFound("Old bucket record is gone");
  if (!response.ok || !response.body) throw new Error("Old bucket returned HTTP " + response.status);
  const buffer = new Uint8Array(maxBytes);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return buffer.subarray(0, offset);
      if (offset + chunk.value.length > maxBytes) {
        await reader.cancel();
        throw new Error("Old record is too large");
      }
      buffer.set(chunk.value, offset);
      offset += chunk.value.length;
    }
  } finally { reader.releaseLock(); }
}
