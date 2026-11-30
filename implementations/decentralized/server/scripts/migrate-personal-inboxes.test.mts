import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { encode, decode } from "@ipld/dag-cbor";
import { personalInboxMigration } from "./personal-inbox-migration.mts";
import { generateInboxCredential, PersonalInboxAuth } from "../../client/src/1-services/personal-inbox-auth";
import { personalEndpoint } from "../../client/src/1-services/personal-inbox-format";
import { PersonalInbox } from "../../client/src/1-services/personal-inbox";

test("seals a complete D1 snapshot using the owner's published endpoint and preserves IDs, order and pins", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE inboxes(inbox_seq INTEGER PRIMARY KEY, inbox_id TEXT, account_id INTEGER);
      CREATE TABLE actors(account_id INTEGER, did TEXT);
      CREATE TABLE inbox_messages(message_seq INTEGER PRIMARY KEY, inbox_seq INTEGER, message_id TEXT,
        created_at INTEGER, tags BLOB, object TEXT, metadata BLOB, hash BLOB);
      CREATE TABLE inbox_message_tags(inbox_seq INTEGER, message_seq INTEGER, tag BLOB);
      CREATE TABLE inbox_message_pins(message_seq INTEGER, account_id INTEGER);
      INSERT INTO inboxes VALUES(0,'shared',0),(1,'old',7);
      INSERT INTO actors VALUES(7,'did:plc:owner');
      INSERT INTO inbox_message_pins VALUES(8,7);
      INSERT INTO inbox_message_tags VALUES(1,8,X'01'),(0,3,X'04');`);
    const message = {
      t: [Uint8Array.of(1)], o: { url: "graffiti:thing", actor: "did:web:owner.test", channels: [], value: { time: 7 } },
      m: Uint8Array.of(9),
    };
    db.prepare("INSERT INTO inbox_messages VALUES (8,1,'old-id',123,?,?,?,X'00')").run(
      encode(message.t), JSON.stringify(message.o), encode(message.m));
    const { serviceId, recovery } = await generateInboxCredential();
    const origin = "https://host.example";
    const endpoint = personalEndpoint(`${origin}/i/${serviceId}`)!;
    const publish = async (did: string) => {
      assert.equal(did, "did:plc:owner");
      return { type: "GraffitiInbox", endpoint: endpoint.url };
    };
    const sql: string[] = [];
    await personalInboxMigration(db, origin, publish, async s => { sql.push(s); });
    assert.equal(sql.length, 3);
    db.exec(sql[0]); // Simulate an interrupted import. A regenerated delta must never double-seal.
    const resumed: string[] = [];
    await personalInboxMigration(db, origin, publish, async s => { resumed.push(s); });
    assert.deepEqual(resumed, sql.slice(1));
    db.exec(resumed.join(""));
    db.exec(sql.join(""));
    assert.equal(db.prepare("SELECT inbox_id FROM inboxes WHERE inbox_seq=1").get()?.inbox_id, serviceId);
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_message_tags").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM inbox_message_pins WHERE message_seq=8").get()?.n, 1);
    const row = db.prepare("SELECT * FROM inbox_messages WHERE message_seq=8").get()!;
    assert.equal(row.created_at, 123);
    assert.equal(row.message_id, "old-id");
    const inbox = new PersonalInbox(new PersonalInboxAuth(async () => recovery));
    const page = await inbox.read(endpoint, "export", {}, "token", async () => ({
      cursor: "end", hasMore: false,
      results: [{ id: "old-id", m: { o: JSON.parse(row.object as string), m: decode(row.metadata as Uint8Array), t: decode(row.tags as Uint8Array) } }],
    }));
    assert.deepEqual(page.results[0].m, message);
    await personalInboxMigration(db, origin, publish, async () => { assert.fail("Already converted"); });
    await assert.rejects(personalInboxMigration(db, origin, async () => undefined, async () => {}), /owner-published/);
    await assert.rejects(personalInboxMigration(db, "https://wrong.example", publish, async () => {}), /owner-published/);
  } finally { db.close(); }
});
