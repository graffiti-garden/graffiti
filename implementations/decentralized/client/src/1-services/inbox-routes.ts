import { encode } from "@ipld/dag-cbor";
import { sha256 } from "@noble/hashes/webcrypto.js";

export type InboxRoute = { channel: string } | { url: string };

export function inboxRoutes(object: { url: string; channels: string[] }): InboxRoute[] {
  return [{ url: object.url }, ...object.channels.map(channel => ({ channel }))];
}

/** Public lookup label for one plain-inbox route. Low-entropy channel names can be guessed. */
export async function publicInboxTag(route: InboxRoute, recipient?: string): Promise<Uint8Array> {
  if ("url" in route) return new TextEncoder().encode(route.url);
  const context = recipient === undefined
    ? ["graffiti/shared-inbox-tag/v1", route.channel]
    : ["graffiti/personal-inbox-tag/v1", recipient, route.channel];
  return sha256(encode(context));
}
