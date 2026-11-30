import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { encode } from "@ipld/dag-cbor";
import { getPublicKeyAsync } from "@noble/ed25519";
import { MongoClient } from "mongodb";
import { migrateShared } from "../node_modules/.cache/graffiti/migrate-shared.mjs";
import { SharedInboxStore } from "./store.mjs";

const uri = process.env.TEST_MONGODB_URI;
test("offline shared migration preflights channel knowledge and preserves pins and expiry on rerun", { skip: !uri }, async t => {
  const snapshot = new DatabaseSync(":memory:");
  const client = new MongoClient(uri);
  const db = client.db("graffiti_shared_migration_" + randomUUID().replaceAll("-", ""));
  t.after(async () => { snapshot.close(); try { await db.dropDatabase(); } finally { await client.close(); } });
  snapshot.exec(`
    CREATE TABLE inbox_messages(message_seq INTEGER, inbox_seq INTEGER, tags BLOB, object TEXT, metadata BLOB, created_at INTEGER);
    CREATE TABLE inbox_message_pins(message_seq INTEGER, account_id INTEGER);
    INSERT INTO inbox_message_pins VALUES(1, 7), (1, 8);
  `);
  const stamp = Date.now() - 5_000;
  const route = "https://test.example/i/shared", channel = "the original channel";
  const url = "graffiti:test:object", utf8 = new TextEncoder();
  const key = await getPublicKeyAsync(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(channel))));
  const object = { url, actor: "did:example:owner", channels: [], value: { stamp } };
  const tags = encode([utf8.encode(url), Uint8Array.of(0, ...key)]);
  snapshot.prepare("INSERT INTO inbox_messages VALUES (1,0,?,?,?,?)").run(tags, JSON.stringify(object), encode(Uint8Array.of(1)), stamp);
  const store = new SharedInboxStore(db);
  await store.initialize();
  await assert.rejects(migrateShared(snapshot, store, route), /Missing channel name/);
  assert.equal(await store.messages.countDocuments(), 0);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await migrateShared(snapshot, store, route, [channel]), { messages: 1, copies: 2, sponsorships: 4 });
    assert.equal(await store.messages.countDocuments(), 2);
    assert.equal(await store.pins.countDocuments(), 4);
    assert.equal(await store.messages.countDocuments({ pinCount: 2, expires: new Date(stamp + 30 * 86400000) }), 2);
  }
});
