import { GraffitiBytesJSONSchema, GraffitiErrorNotFound, type JSONSchema } from "@graffiti-garden/api";
import { assert, describe, expect, test } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { Miniflare } from "miniflare";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { looseObject, number, literal } from "zod/mini";
import { Inboxes, MessageResultSchema } from "../index.js";
import { compactMessage } from "../compact.js";
import { useCloudflareTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";

const Cursor = looseObject({ version: literal(2), createdAt: number(), sinceSeq: number() });
const decodeCursor = (cursor: string) => Cursor.parse(dagCborDecode(Buffer.from(cursor, "base64url")));
const encodeCursor = (cursor: ReturnType<typeof decodeCursor>) => Buffer.from(dagCborEncode(cursor)).toString("base64url");

describe("Inbox retention", () => {
  const environment = useCloudflareTestEnvironment();
  const inboxes = new Inboxes();
  const [owner, other] = decentralizedTestUsers;
  const message = (tag = crypto.getRandomValues(new Uint8Array(32))) => ({
    tags: [tag], payload: new Uint8Array(),
    object: { url: `graffiti:${crypto.randomUUID()}`, actor: owner.actor, channels: [], value: {} },
  });
  // These worker tests exercise arbitrary wire tags, including empty byte strings.
  const sendMessage = async (endpoint: string, entry: ReturnType<typeof message>) => {
    const response = await fetch(`${endpoint}/send`, {
      method: "PUT", headers: { "Content-Type": "application/cbor" },
      body: await graffitiToCBOR({ m: compactMessage(entry) }),
    });
    if (!response.ok) throw new Error(`Send failed: ${response.status}`);
    return dagCborDecode<{ id: string }>(await response.arrayBuffer()).id;
  };
  const request = (endpoint: string, body: unknown, token?: string) => fetch(`${endpoint}/query`, {
    method: "POST", headers: { "Content-Type": "application/cbor", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: dagCborEncode(body).slice(),
  });
  const query = async (endpoint: string, body: unknown, token?: string) => {
    const response = await request(endpoint, body, token);
    expect(response.status).toBe(200);
    return MessageResultSchema.parse(dagCborDecode(await response.arrayBuffer()));
  };

  test("the AUTOINCREMENT migration preserves messages, tags, pins, and timestamps", async () => {
    // Use a separate database so the upgrade starts from the deployed schema.
    const runtime = new Miniflare({
      modules: true, scriptPath: "worker.mjs",
      script: 'export default { fetch() { return new Response("ok"); } }',
      compatibilityDate: "2025-12-26", d1Databases: { DB: "retention-migration-test" },
    });
    try {
      await runtime.ready;
      const db = await runtime.getD1Database("DB");
      const migrations = new URL("../../../../../../../server/migrations/", import.meta.url);
      const migration = "0012_inbox_retention.sql";
      const apply = async (name: string) => {
        const sql = await readFile(new URL(name, migrations), "utf8");
        const statements = sql.replace(/^--.*$/gmu, "").split(";")
          .map((statement) => statement.trim()).filter(Boolean);
        await db.batch(statements.map((statement) => db.prepare(statement)));
      };
      for (const name of (await readdir(migrations)).filter((name) => name.endsWith(".sql") && name < migration).sort()) {
        await apply(name);
      }

      // Include both inbox types, nonconsecutive IDs, and existing pin times.
      await db.prepare("INSERT INTO accounts (account_id, created_at) VALUES (1, 123)").run();
      await db.prepare("INSERT INTO inboxes (inbox_seq, inbox_id, account_id, created_at) VALUES (1, 'personal', 1, 123)").run();
      for (const [sequence, inbox] of [[7, 0], [42, 1]]) {
        const sending = message();
        sending.tags.push(crypto.getRandomValues(new Uint8Array(32)));
        await db.prepare(`INSERT INTO inbox_messages
            (message_seq, message_id, inbox_seq, hash, tags, object, metadata, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(sequence, `message-${sequence}`, inbox, crypto.getRandomValues(new Uint8Array(32)),
            dagCborEncode(sending.tags), JSON.stringify(sending.object), dagCborEncode(sending.payload), 1000 + sequence).run();
        for (const tag of sending.tags) {
          await db.prepare("INSERT INTO inbox_message_tags (message_seq, inbox_seq, tag) VALUES (?, ?, ?)")
            .bind(sequence, inbox, tag).run();
        }
        await db.prepare("INSERT INTO inbox_message_pins (message_seq, account_id, created_at) VALUES (?, 1, ?)")
          .bind(sequence, 2000 + sequence).run();
      }
      const tables = ["inbox_messages", "inbox_message_tags", "inbox_message_pins"];
      const snapshot = () => Promise.all(tables.map(async (table) =>
        (await db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).results));
      const before = await snapshot();
      await apply(migration);
      expect(await snapshot()).toEqual(before);
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

      // Cascades still work, but even an empty inbox cannot reuse an old ID.
      await db.prepare("DELETE FROM inbox_messages").run();
      for (const table of tables.slice(1)) {
        expect((await db.prepare(`SELECT * FROM ${table}`).all()).results).toEqual([]);
      }
      const next = await db.prepare(`INSERT INTO inbox_messages
          (message_id, inbox_seq, hash, tags, object, metadata, created_at)
          VALUES ('next', 0, X'01', X'80', '{}', X'40', 3000) RETURNING message_seq`)
        .first<number>("message_seq");
      expect(next).toBeGreaterThan(42);
    } finally {
      await runtime.dispose();
    }
  });

  test("a filter on additional properties cannot break a query containing binary data", async () => {
    const channel = crypto.randomUUID();
    const entry = message(crypto.getRandomValues(new Uint8Array(32)));
    const index = { ...entry.object, channels: [channel], value: { data: new Blob(["example"]) } };
    const endpoint = owner.inboxEndpoint;
    const id = await inboxes.send(endpoint, index, new Uint8Array());
    const data = { not: { additionalProperties: { type: "number" } } } as const;
    const schema = { properties: { value: { properties: { data } } } };
    const results = await Array.fromAsync(inboxes.query(endpoint, { channels: [channel], schema }, { token: owner.token }));
    expect(results.map(result => result.messageId)).toContain(id);
  });

  test("nested text fields can be queried alongside Blobs with a text method", async () => {
    const channel = crypto.randomUUID();
    const endpoint = owner.inboxEndpoint;
    const send = (body: object) => inboxes.send(
      endpoint,
      { ...message().object, channels: [channel], value: { body } },
      new Uint8Array(),
    );
    await send(new Blob(["binary"]));
    const id = await send({ text: "note" });
    const body = { properties: { text: { type: "string" } }, required: ["text"] } as const;
    const schema = { properties: { value: { properties: { body } } } };
    const results = await Array.fromAsync(inboxes.query(endpoint, { channels: [channel], schema }, { token: owner.token }));
    expect(results.map(result => result.messageId)).toContain(id);
  });

  test("distinguishes indexed byte strings from JSON records and exports the opaque payload", async () => {
    const tag = crypto.getRandomValues(new Uint8Array(32));
    const send = (data: object) => {
      const entry = message(tag);
      entry.object.value = { data };
      return sendMessage(owner.inboxEndpoint, entry);
    };
    const emptyRecord = await send({});
    const record = await send({ "0": 255, size: 1 });
    const emptyBytes = await send(new Blob());
    const bytes = await send(new Blob([Uint8Array.of(255)]));

    const matching = (data: JSONSchema) => query(owner.inboxEndpoint, {
      tags: [tag], schema: { properties: { value: { properties: { data } } } },
    }, owner.token);
    const { results } = await matching(GraffitiBytesJSONSchema);
    expect(results.map(result => result.messageId).sort()).toEqual([emptyBytes, bytes].sort());
    const exported = (await Array.fromAsync(inboxes.export(owner.inboxEndpoint, owner.token)))
      .find(result => result.messageId === bytes);
    assert(exported);
    expect(exported).not.toHaveProperty("index");
    for (const entry of [...results, exported]) {
      expect(entry.payload).toEqual(new Uint8Array());
    }
    const records = await matching({ not: GraffitiBytesJSONSchema });
    expect(records.results.map(result => result.messageId).sort()).toEqual([emptyRecord, record].sort());
  });

  test("expires only old unpinned shared entries; preserves personal and recent entries", async () => {
    const shared = message();
    const pinned = message();
    const personal = message();
    const recent = message();
    const ids = await Promise.all([
      sendMessage(decentralizedSharedInbox, shared), sendMessage(decentralizedSharedInbox, pinned),
      sendMessage(owner.inboxEndpoint, personal), sendMessage(decentralizedSharedInbox, recent),
    ]);
    await inboxes.pin(decentralizedSharedInbox, ids[1], owner.token);
    await inboxes.pin(decentralizedSharedInbox, ids[1], other.token);
    const db = await environment.database();
    // One scheduled run must drain a backlog larger than one delete batch.
    const backlogPrefix = crypto.randomUUID();
    await db.prepare(`WITH RECURSIVE backlog(n) AS (
        SELECT 1 UNION ALL SELECT n + 1 FROM backlog WHERE n < 1001
      ) INSERT INTO inbox_messages (message_id, hash, inbox_seq, tags, object_cbor, metadata, created_at)
        SELECT ? || n, randomblob(32), m.inbox_seq, m.tags, m.object_cbor, m.metadata, 0
        FROM inbox_messages m CROSS JOIN backlog WHERE m.message_id = ?`)
      .bind(backlogPrefix, ids[0]).run();
    for (const id of ids.slice(0, 3)) await db.prepare("UPDATE inbox_messages SET created_at = ? WHERE message_id = ?")
      .bind(0, id).run();
    const tags = [...shared.tags, ...pinned.tags, ...recent.tags];
    const retained = await query(decentralizedSharedInbox, { tags, schema: {} });
    expect(retained.results.map(m => m.messageId).sort()).toEqual([ids[1], ids[3]].sort());
    expect((await query(owner.inboxEndpoint, { tags: personal.tags, schema: {} }, owner.token)).results.map((m) => m.messageId)).toEqual([ids[2]]);
    // An expired entry cannot be rescued by a late pin, even before physical GC.
    // An expired entry does not prevent a concurrent live entry from being pinned.
    await Promise.all([
      expect(inboxes.pin(decentralizedSharedInbox, ids[0], owner.token))
        .rejects.toBeInstanceOf(GraffitiErrorNotFound),
      expect(inboxes.pin(decentralizedSharedInbox, ids[3], owner.token))
        .resolves.toBeUndefined(),
    ]);
    expect(await db.prepare(`SELECT p.message_seq FROM inbox_message_pins p
        JOIN inbox_messages m ON m.message_seq = p.message_seq WHERE m.message_id = ?`)
      .bind(ids[3]).first()).not.toBeNull();
    await inboxes.unpin(decentralizedSharedInbox, ids[3], owner.token);
    await inboxes.unpin(decentralizedSharedInbox, ids[1], owner.token);
    expect((await query(decentralizedSharedInbox, { tags, schema: {} })).results.map((m) => m.messageId)).toContain(ids[1]);
    await inboxes.unpin(decentralizedSharedInbox, ids[1], other.token);
    expect((await query(decentralizedSharedInbox, { tags, schema: {} })).results.map((m) => m.messageId)).toEqual([ids[3]]);
    await environment.collectExpiredMessages();
    expect(await db.prepare("SELECT COUNT(*) AS count FROM inbox_messages WHERE message_id LIKE ?")
      .bind(`${backlogPrefix}%`).first("count")).toBe(0);
    for (const id of ids.slice(0, 2)) {
      expect(await db.prepare("SELECT message_id FROM inbox_messages WHERE message_id = ?").bind(id).first()).toBeNull();
    }
    for (const id of ids.slice(2)) {
      expect(await db.prepare("SELECT message_id FROM inbox_messages WHERE message_id = ?").bind(id).first()).not.toBeNull();
    }
  });

  test("a live duplicate retains its arrival deadline; an expired resend receives a new ID and position", async () => {
    const sending = message();
    const first = await sendMessage(decentralizedSharedInbox, sending);
    const db = await environment.database();
    const row = () => db.prepare("SELECT message_seq, created_at FROM inbox_messages WHERE message_id = ?")
      .bind(first).first<{ message_seq: number; created_at: number }>();
    const before = await row();
    expect(before!.created_at).toBeGreaterThan(Date.now() - 60_000);
    // A duplicate should not advance AUTOINCREMENT just to discard the insert.
    const sequence = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'inbox_messages'").first<number>("seq");
    const beforeSequence = await sequence();
    expect(await sendMessage(decentralizedSharedInbox, sending)).toBe(first);
    expect(await row()).toEqual(before);
    expect(await sequence()).toBe(beforeSequence);
    const filter = { tags: sending.tags, schema: {} };
    const initial = await query(decentralizedSharedInbox, filter);
    expect(initial.results.map((m) => m.messageId)).toEqual([first]);
    await db.prepare("UPDATE inbox_messages SET created_at = 0 WHERE message_id = ?").bind(first).run();

    // Expiry is silent. Only a subsequent delivery advances the result stream.
    expect((await query(decentralizedSharedInbox, filter)).results).toEqual([]);
    const cursor = encodeCursor({ ...decodeCursor(initial.cursor), waitTil: 0 });
    const resume = () => Array.fromAsync(inboxes.query(decentralizedSharedInbox, { cursor }));
    expect(await resume()).toEqual([]);
    const replacement = await sendMessage(decentralizedSharedInbox, sending);
    expect(replacement).not.toBe(first);
    expect(await resume()).toEqual([
      { messageId: replacement, payload: sending.payload, pinnedByMe: false },
    ]);
  });

  test("bulk tag indexing handles binary tags and empty sets, and repairs missing rows", async () => {
    // More tags than D1 permits bound parameters, including empty bytes and
    // every byte value, exercise the JSON-to-BLOB conversion without truncation.
    const manyTags = [new Uint8Array(), Uint8Array.from({ length: 256 }, (_, i) => i),
      ...Array.from({ length: 128 }, () => crypto.getRandomValues(new Uint8Array(32)))];
    const db = await environment.database();
    for (const tags of [[], manyTags]) {
      const sending = { ...message(), tags };
      const id = await sendMessage(decentralizedSharedInbox, sending);
      const indexed = async () => (await db.prepare(`
          SELECT lower(hex(t.tag)) AS tag FROM inbox_message_tags t
          JOIN inbox_messages m ON m.message_seq = t.message_seq
          WHERE m.message_id = ? ORDER BY tag
        `).bind(id).all<{ tag: string }>()).results.map((row) => row.tag);
      const expected = tags.map((tag) => Buffer.from(tag).toString("hex")).sort();
      expect(await indexed()).toEqual(expected);

      // A duplicate must restore a missing index row without duplicating others.
      if (tags.length) {
        await db.prepare(`DELETE FROM inbox_message_tags WHERE tag = ? AND message_seq =
            (SELECT message_seq FROM inbox_messages WHERE message_id = ?)`)
          .bind(tags[0], id).run();
        expect(await indexed()).toHaveLength(tags.length - 1);
      }
      expect(await sendMessage(decentralizedSharedInbox, sending)).toBe(id);
      expect(await indexed()).toEqual(expected);
    }
  });

  test("garbage collection cannot reuse the highest cursor position", async () => {
    const sending = message();
    const id = await sendMessage(decentralizedSharedInbox, sending);
    const db = await environment.database();
    const old = await db.prepare("SELECT message_seq FROM inbox_messages WHERE message_id = ?").bind(id).first<{ message_seq: number }>();
    await db.prepare("UPDATE inbox_messages SET created_at = 0 WHERE message_id = ?").bind(id).run();
    await environment.collectExpiredMessages();
    const next = await sendMessage(decentralizedSharedInbox, message(sending.tags[0]));
    const current = await db.prepare("SELECT message_seq FROM inbox_messages WHERE message_id = ?").bind(next).first<{ message_seq: number }>();
    expect(current!.message_seq).toBeGreaterThan(old!.message_seq);
  });

  test("renews the cursor only when a paged scan catches up", async () => {
    const tag = crypto.getRandomValues(new Uint8Array(32));
    await Promise.all(Array.from({ length: 112 }, () => sendMessage(decentralizedSharedInbox, message(tag))));
    const first = await query(decentralizedSharedInbox, { tags: [tag], schema: {} });
    expect(first.hasMore).toBe(true);
    const oldAnchor = Date.now() - 24 * 60 * 60 * 1000;
    const second = await query(decentralizedSharedInbox, { cursor: encodeCursor({ ...decodeCursor(first.cursor), createdAt: oldAnchor }) });
    expect(second.hasMore).toBe(true);
    expect(decodeCursor(second.cursor).createdAt).toBe(oldAnchor);
    const final = await query(decentralizedSharedInbox, { cursor: second.cursor });
    expect(final.hasMore).toBe(false);
    expect(decodeCursor(final.cursor).createdAt).toBeGreaterThan(oldAnchor);
    const expired = encodeCursor({ ...decodeCursor(final.cursor), createdAt: Date.now() - 30 * 24 * 60 * 60 * 1000 - 1, waitTil: 0 });
    expect((await request(decentralizedSharedInbox, { cursor: expired })).status).toBe(410);
  });

  test("rolls back the message if inserting its tag index fails", async () => {
    const sending = message();
    sending.tags.push(crypto.getRandomValues(new Uint8Array(32)));
    const db = await environment.database();
    // Fail on the second tag, after the first has already been inserted.
    const hexTag = Buffer.from(sending.tags[1]).toString("hex");
    await db.prepare(`CREATE TRIGGER reject_test_tag BEFORE INSERT ON inbox_message_tags
        WHEN NEW.tag = X'${hexTag}' BEGIN SELECT RAISE(ABORT, 'Test index failure'); END`).run();
    try {
      await expect(sendMessage(decentralizedSharedInbox, sending)).rejects.toThrow();
      expect(await db.prepare("SELECT message_id FROM inbox_messages WHERE object_cbor = ?").bind(dagCborEncode(sending.object)).first()).toBeNull();
      expect(await db.prepare("SELECT message_seq FROM inbox_message_tags WHERE tag = ?")
        .bind(sending.tags[0]).first()).toBeNull();
    } finally {
      await db.prepare("DROP TRIGGER reject_test_tag").run();
    }
    const id = await sendMessage(decentralizedSharedInbox, sending);
    expect((await query(decentralizedSharedInbox, { tags: sending.tags, schema: {} })).results.map((m) => m.messageId)).toEqual([id]);
  });
});
