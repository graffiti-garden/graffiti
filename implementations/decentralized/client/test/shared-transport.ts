import type { JSONSchema } from "@graffiti-garden/api";
import { decode, encode } from "@ipld/dag-cbor";
import type { Message } from "../src/1-services/4-inboxes";
import type { InboxRoute } from "../src/1-services/inbox-routes";
import { decentralizedSharedInbox, sqliteTestInbox } from "./environment";

// Protocol tests already run a Miniflare inbox and exercise its immutable
// message, pagination and pin semantics. Adapt that fixture at the QE boundary;
// Mongo's real protocol and encryption have separate tests.
const fixture = async () => new (await import("../src/1-services/4-inboxes")).Inboxes();
export const sharedIdPrefix = "graffiti.shared.message.v1:";
const address = (endpoint: string) => endpoint === decentralizedSharedInbox ? sqliteTestInbox : endpoint;
const cursors: { cursor: string; waitTil?: number }[] = [];
const tag = (lookup: InboxRoute) => encode(["test projection", lookup]).slice();

export async function sendSharedProjection(endpoint: string, lookup: InboxRoute, message: Message<{}>) {
  const metadata = decode<Record<string, unknown>>(message.m);
  const id = await (await fixture()).send(address(endpoint), {
    ...message, t: [tag(lookup)], m: encode({ ...metadata, fixtureTags: message.t }),
  });
  return endpoint === decentralizedSharedInbox ? sharedIdPrefix + id : id;
}

export async function readSharedProjection(
  endpoint: string, lookup: InboxRoute, _schema: JSONSchema, after: number, signal?: AbortSignal,
) {
  const previous = after === 0 ? undefined : cursors[after - 1];
  if (previous?.waitTil && previous.waitTil > Date.now()) {
    await new Promise(resolve => setTimeout(resolve, previous.waitTil! - Date.now()));
  }
  const page = await (await fixture()).query(address(endpoint), previous
    ? { cursor: previous.cursor } : { tags: [tag(lookup)], schema: {} }, undefined, signal);
  const messages = endpoint !== decentralizedSharedInbox ? page.results : page.results.map(entry => {
    const { fixtureTags, ...metadata } = decode<Record<string, unknown>>(entry.m.m);
    // Some protocol unit tests supply a signed candidate directly.
    return Array.isArray(fixtureTags) ? {
      ...entry, id: sharedIdPrefix + entry.id, m: { ...entry.m, t: fixtureTags as Uint8Array[], m: encode(metadata) },
    } : entry;
  });
  return { messages, after: cursors.push({ cursor: page.cursor, waitTil: page.waitTil }), hasMore: page.hasMore };
}

export async function setSharedPins(endpoint: string, ids: string[], token: string, pin: boolean) {
  const http = await fixture();
  const local = ids.map(id => id.slice(sharedIdPrefix.length));
  return pin ? http.pin(address(endpoint), local, token) : http.unpin(address(endpoint), local, token);
}
