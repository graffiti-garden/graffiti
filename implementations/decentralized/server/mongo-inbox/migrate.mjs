// Run on a trusted machine against a frozen D1 snapshot and an offline MongoDB.
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { decode } from "@ipld/dag-cbor";
import { MongoClient } from "mongodb";
import { getPublicKeyAsync } from "@noble/ed25519";
import { MessageBaseSchema } from "../../client/src/1-services/4-inboxes.ts";
import { inboxRoutes } from "../../client/src/1-services/inbox-routes.ts";
import { sealSharedProjection } from "../../client/src/1-services/shared-inbox/transport.ts";
import { SharedInboxStore } from "./store.mjs";

const retention = 30 * 24 * 60 * 60 * 1000;
const asHex = bytes => Buffer.from(bytes).toString("hex");
const utf8 = new TextEncoder();

// Only the offline converter understands the previous Ed25519 routing labels.
async function channelLabel(name) {
  const seed = await crypto.subtle.digest("SHA-256", utf8.encode(name));
  return "00" + asHex(await getPublicKeyAsync(new Uint8Array(seed)));
}

export async function migrateShared(snapshot, store, endpoint, additionalChannels = []) {
  if (new URL(endpoint).protocol !== "https:") throw new Error("Use the production HTTPS inbox URL for key derivation");
  const names = new Map();
  const addName = async name => {
    if (typeof name !== "string") throw new Error("A channel name must be a string");
    names.set(await channelLabel(name), name);
  };
  for (const { name } of snapshot.prepare(`
    SELECT DISTINCT j.value AS name FROM inbox_messages AS m, json_each(m.object, '$.channels') AS j
    WHERE m.inbox_seq <> 0 AND j.type = 'text'
  `).iterate()) await addName(name);
  for (const name of additionalChannels) await addName(name);

  const rows = snapshot.prepare(`
    SELECT message_seq, tags, object, metadata, created_at FROM inbox_messages AS m
    WHERE inbox_seq = 0 AND (m.created_at IS NULL OR m.created_at > ? OR EXISTS (
      SELECT 1 FROM inbox_message_pins AS p WHERE p.message_seq = m.message_seq))
    ORDER BY message_seq
  `);
  const pins = snapshot.prepare("SELECT account_id FROM inbox_message_pins WHERE message_seq = ?");
  const cutoff = Date.now() - retention;
  function convert(row) {
    const message = MessageBaseSchema.parse({ t: decode(row.tags), o: JSON.parse(row.object), m: decode(row.metadata) });
    const [urlTag, ...tags] = message.t;
    if (!urlTag || !Buffer.from(urlTag).equals(utf8.encode(message.o.url)) ||
        message.o.channels.length || Array.isArray(message.o.allowed)) {
      throw new Error("Unexpected shared announcement at D1 sequence " + row.message_seq);
    }
    const channels = tags.map(tag => {
      const name = names.get(asHex(tag));
      if (name === undefined) {
        throw new Error("Missing channel name for D1 sequence " + row.message_seq + "; supply the author's channel list");
      }
      return name;
    });
    return { message, routes: inboxRoutes({ url: message.o.url, channels }) };
  }

  // Check every source row and label before the first destination write.
  for (const row of rows.iterate(cutoff)) convert(row);
  let messages = 0, copies = 0, sponsorships = 0;
  for (const row of rows.iterate(cutoff)) {
    const { message, routes } = convert(row);
    const accounts = pins.all(row.message_seq);
    for (const route of routes) {
      const sealed = await sealSharedProjection(endpoint, route, message, (scope, keys) => store.keys({ scope, keys }));
      await store.handle("send", sealed);
      for (const { account_id } of accounts) await store.setPins([sealed.id], account_id, true);
      // Historical pre-timestamp D1 entries had no expiry.
      const expires = new Date(row.created_at === null ? 8640000000000000 : row.created_at + retention);
      const saved = await store.messages.updateOne({ _id: sealed.id }, { $set: { expires } });
      if (!saved.matchedCount) throw new Error("Lost destination entry at D1 sequence " + row.message_seq);
      sponsorships += accounts.length;
      copies++;
    }
    messages++;
  }
  return { messages, copies, sponsorships };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, endpoint, channelFile] = process.argv.slice(2);
  const { MONGODB_URI, MONGODB_DB } = process.env;
  if (!source || !endpoint || !MONGODB_URI || !MONGODB_DB) {
    throw new Error("Set MONGODB_URI and MONGODB_DB, then pass SNAPSHOT.sqlite HTTPS_INBOX_URL [CHANNELS.json]");
  }
  const additional = channelFile ? JSON.parse(await readFile(channelFile, "utf8")) : [];
  if (!Array.isArray(additional)) throw new Error("CHANNELS.json must contain an array of names");
  const snapshot = new DatabaseSync(source, { readOnly: true });
  const client = new MongoClient(MONGODB_URI);
  try {
    const store = new SharedInboxStore(client.db(MONGODB_DB));
    await store.initialize();
    console.log(await migrateShared(snapshot, store, endpoint, additional));
  } finally {
    snapshot.close();
    await client.close();
  }
}
