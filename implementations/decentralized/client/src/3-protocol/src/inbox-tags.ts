import { getPublicKeyAsync } from "@noble/ed25519";
import { sha256 } from "@noble/hashes/webcrypto.js";

// Keep the existing inbox lookup keys. These bytes are only for indexing.
export async function channelTag(channel: string): Promise<Uint8Array> {
  const seed = await sha256(new TextEncoder().encode(channel));
  return Uint8Array.of(0, ...await getPublicKeyAsync(seed));
}

export async function inboxTags(object: { url: string; channels: string[] }): Promise<Uint8Array[]> {
  return [new TextEncoder().encode(object.url), ...await Promise.all(object.channels.map(channelTag))];
}
