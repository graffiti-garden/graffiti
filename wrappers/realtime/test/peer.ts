import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { Channel, type Change, type Notice } from "../src/channel.js";
import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { testServers } from "./options.js";

export function start(database: string, channel: string, actors: string[] = [], failLookup = false) {
  const graffiti = new GraffitiLocal({ pouchDBOptions: { name: database }, continueBuffer: 0 });
  const received: { change: Change; recipient: string | null }[] = [];
  const notices: Notice[] = [];
  const errors: string[] = [];
  const get = graffiti.get.bind(graffiti);
  graffiti.get = (...args) => {
    if (failLookup) { failLookup = false; return Promise.reject(new Error("Temporary proof lookup failure")); }
    return get(...args);
  };
  const room = new Channel(graffiti, channel, (change, recipient) => {
    if ("read" in change.object) notices.push(change.object);
    else received.push({ change: { object: change.object, tombstone: change.tombstone }, recipient });
  }, error => errors.push(String(error)), testServers, (actor, url, tombstone) => {
    const change = received.findLast(entry => entry.recipient === actor && entry.change.object.url === url)?.change;
    if (change && change.tombstone === tombstone) return change.object;
  });
  actors.forEach(actor => room.authenticate({ actor }));
  return {
    room, received, notices, errors, graffiti,
    async proof(actor: string): Promise<GraffitiObjectBase> {
      return (await Reflect.get(room, "bindings").get(actor)).object;
    },
    transport: Reflect.get(room, "transport"),
  };
}
Object.assign(window, { testPeer: { start } });
