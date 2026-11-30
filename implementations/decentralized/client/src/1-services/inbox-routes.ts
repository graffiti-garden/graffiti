import { encode, decode } from "@ipld/dag-cbor";

export type InboxRoute = { url: string } | { channel: string };

export function inboxRoutes(object: { url: string; channels: string[] }): InboxRoute[] {
  return [{ url: object.url }, ...[...new Set(object.channels)].map(channel => ({ channel }))];
}

// A local selector for the existing byte-tag API. A URL can also be a channel.
const format = "graffiti.inbox.route.v1";
export function inboxRouteTag(route: InboxRoute): Uint8Array {
  return encode([format, ...("url" in route ? [0, route.url] : [1, route.channel])]);
}

export function readInboxRoute(tag: Uint8Array): InboxRoute | undefined {
  if (tag[0] !== 0x83) return; // DAG-CBOR array of three fields
  let tuple: unknown;
  try { tuple = decode(tag); } catch { return; }
  if (!Array.isArray(tuple) || tuple[0] !== format) return;
  if (typeof tuple[2] !== "string" || (tuple[1] !== 0 && tuple[1] !== 1)) throw new Error("Invalid inbox route");
  return tuple[1] === 0 ? { url: tuple[2] } : { channel: tuple[2] };
}

// An empty shared query still has a service cursor. Its explicit tag prevents
// the filter from being sent to an unversioned endpoint, even for a custom URL.
const noRoutes = encode(["graffiti.inbox.empty.v1"]);
export function inboxChannelTags(channels: string[]): Uint8Array[] {
  return channels.length ? channels.map(channel => inboxRouteTag({ channel })) : [noRoutes.slice()];
}
export function emptyInboxRoutes(tags: Uint8Array[]): boolean {
  return tags.length === 1 && tags[0].length === noRoutes.length && noRoutes.every((b, i) => tags[0][i] === b);
}
