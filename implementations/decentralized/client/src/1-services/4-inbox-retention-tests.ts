import { assert, describe, expect, test } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { looseObject, number, literal } from "zod/mini";
import { GraffitiBytesJSONSchema, type JSONSchema } from "@graffiti-garden/api";
import { Inboxes, MessageResultSchema } from "./4-inboxes";
import { DecentralizedTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "../../test/environment";

const Cursor = looseObject({ version: literal(2), createdAt: number(), sinceSeq: number() });
const decodeCursor = (cursor: string) => Cursor.parse(dagCborDecode(Buffer.from(cursor, "base64url")));
const encodeCursor = (cursor: ReturnType<typeof decodeCursor>) => Buffer.from(dagCborEncode(cursor)).toString("base64url");

export function inboxRetentionTests(environment: DecentralizedTestEnvironment) {
  describe("Inbox retention", () => {
    const inboxes = new Inboxes();
    const [owner, other] = decentralizedTestUsers;
    const message = (tag = crypto.getRandomValues(new Uint8Array(32))) => ({
      t: [tag], m: new Uint8Array(),
      o: { url: `graffiti:${crypto.randomUUID()}`, actor: owner.actor, channels: [], value: {} },
    });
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
        const migrations = new URL("../../../server/migrations/", import.meta.url);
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
          sending.t.push(crypto.getRandomValues(new Uint8Array(32)));
          await db.prepare(`INSERT INTO inbox_messages
            (message_seq, message_id, inbox_seq, hash, tags, object, metadata, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .bind(sequence, `message-${sequence}`, inbox, crypto.getRandomValues(new Uint8Array(32)),
              dagCborEncode(sending.t), JSON.stringify(sending.o), dagCborEncode(sending.m), 1000 + sequence).run();
          for (const tag of sending.t) {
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

    test("distinguishes byte strings from JSON records and preserves them in exports", async () => {
      const tag = crypto.getRandomValues(new Uint8Array(32));
      const send = (data: object) => {
        const entry = message(tag);
        entry.o.value = { data };
        return inboxes.send(owner.inboxEndpoint, entry);
      };
      const emptyRecord = await send({});
      const record = await send({ "0": 255, size: 1 });
      const emptyBytes = await send(new Blob());
      const bytes = await send(new Blob([Uint8Array.of(255)]));

      const matching = (data: JSONSchema) => inboxes.query(owner.inboxEndpoint, {
        tags: [tag], schema: { properties: { value: { properties: { data } } } },
      }, owner.token);
      const { results } = await matching(GraffitiBytesJSONSchema);
      expect(results.map(result => result.id)).toEqual([emptyBytes, bytes]);
      let page = await inboxes.export(owner.inboxEndpoint, owner.token);
      while (page.hasMore && !page.results.some(result => result.id === bytes)) {
        page = await inboxes.export(owner.inboxEndpoint, owner.token, page.cursor);
      }
      const exported = page.results.find(result => result.id === bytes);
      for (const blob of [results[1].m.o.value.data, exported?.m.o.value.data]) {
        assert(blob instanceof Blob);
        expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(255));
      }
      const records = await matching({ not: GraffitiBytesJSONSchema });
      expect(records.results.map(result => result.id)).toEqual([emptyRecord, record]);
    });

    test("expires only old unpinned shared entries; preserves personal and recent entries", async () => {
      const shared = message();
      const pinned = message();
      const personal = message();
      const recent = message();
      const ids = await Promise.all([
        inboxes.send(decentralizedSharedInbox, shared), inboxes.send(decentralizedSharedInbox, pinned),
        inboxes.send(owner.inboxEndpoint, personal), inboxes.send(decentralizedSharedInbox, recent),
      ]);
      await inboxes.pin(decentralizedSharedInbox, [ids[1]], owner.token);
      await inboxes.pin(decentralizedSharedInbox, [ids[1]], other.token);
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
      const tags = [...shared.t, ...pinned.t, ...recent.t];
      expect((await query(decentralizedSharedInbox, { tags, schema: {} })).results.map((m) => m.id)).toEqual([ids[1], ids[3]]);
      expect((await query(owner.inboxEndpoint, { tags: personal.t, schema: {} }, owner.token)).results.map((m) => m.id)).toEqual([ids[2]]);
      // An expired entry cannot be rescued by a late pin, even before physical GC.
      await expect(inboxes.pin(decentralizedSharedInbox, [ids[0]], owner.token)).rejects.toThrow();
      // Including a live entry must not turn that failure into partial pinning.
      await expect(inboxes.pin(decentralizedSharedInbox, [ids[0], ids[3]], owner.token)).rejects.toThrow();
      expect(await db.prepare(`SELECT p.message_seq FROM inbox_message_pins p
        JOIN inbox_messages m ON m.message_seq = p.message_seq WHERE m.message_id = ?`)
        .bind(ids[3]).first()).toBeNull();
      await inboxes.unpin(decentralizedSharedInbox, [ids[1]], owner.token);
      expect((await query(decentralizedSharedInbox, { tags, schema: {} })).results.map((m) => m.id)).toContain(ids[1]);
      await inboxes.unpin(decentralizedSharedInbox, [ids[1]], other.token);
      expect((await query(decentralizedSharedInbox, { tags, schema: {} })).results.map((m) => m.id)).toEqual([ids[3]]);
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
      const first = await inboxes.send(decentralizedSharedInbox, sending);
      const db = await environment.database();
      const row = () => db.prepare("SELECT message_seq, created_at FROM inbox_messages WHERE message_id = ?")
        .bind(first).first<{ message_seq: number; created_at: number }>();
      const before = await row();
      expect(before!.created_at).toBeGreaterThan(Date.now() - 60_000);
      // A duplicate should not advance AUTOINCREMENT just to discard the insert.
      const sequence = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'inbox_messages'").first<number>("seq");
      const beforeSequence = await sequence();
      expect(await inboxes.send(decentralizedSharedInbox, sending)).toBe(first);
      expect(await row()).toEqual(before);
      expect(await sequence()).toBe(beforeSequence);
      const initial = await query(decentralizedSharedInbox, { tags: sending.t, schema: {} });
      await db.prepare("UPDATE inbox_messages SET created_at = 0 WHERE message_id = ?").bind(first).run();
      const replacement = await inboxes.send(decentralizedSharedInbox, sending);
      expect(replacement).not.toBe(first);
      const cursor = encodeCursor({ ...decodeCursor(initial.cursor), waitTil: 0 });
      expect((await query(decentralizedSharedInbox, { cursor })).results.map((m) => m.id)).toEqual([replacement]);
    });

    test("bulk tag indexing handles binary tags and empty sets, and repairs missing rows", async () => {
      // More tags than D1 permits bound parameters, including empty bytes and
      // every byte value, exercise the JSON-to-BLOB conversion without truncation.
      const manyTags = [new Uint8Array(), Uint8Array.from({ length: 256 }, (_, i) => i),
        ...Array.from({ length: 128 }, () => crypto.getRandomValues(new Uint8Array(32)))];
      const db = await environment.database();
      for (const tags of [[], manyTags]) {
        const sending = { ...message(), t: tags };
        const id = await inboxes.send(decentralizedSharedInbox, sending);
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
        expect(await inboxes.send(decentralizedSharedInbox, sending)).toBe(id);
        expect(await indexed()).toEqual(expected);
      }
    });

    test("garbage collection cannot reuse the highest cursor position", async () => {
      const sending = message();
      const id = await inboxes.send(decentralizedSharedInbox, sending);
      const db = await environment.database();
      const old = await db.prepare("SELECT message_seq FROM inbox_messages WHERE message_id = ?").bind(id).first<{ message_seq: number }>();
      await db.prepare("UPDATE inbox_messages SET created_at = 0 WHERE message_id = ?").bind(id).run();
      await environment.collectExpiredMessages();
      const next = await inboxes.send(decentralizedSharedInbox, message(sending.t[0]));
      const current = await db.prepare("SELECT message_seq FROM inbox_messages WHERE message_id = ?").bind(next).first<{ message_seq: number }>();
      expect(current!.message_seq).toBeGreaterThan(old!.message_seq);
    });

    test("renews the cursor only when a paged scan catches up", async () => {
      const tag = crypto.getRandomValues(new Uint8Array(32));
      await Promise.all(Array.from({ length: 112 }, () => inboxes.send(decentralizedSharedInbox, message(tag))));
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
      sending.t.push(crypto.getRandomValues(new Uint8Array(32)));
      const db = await environment.database();
      // Fail on the second tag, after the first has already been inserted.
      const hexTag = Buffer.from(sending.t[1]).toString("hex");
      await db.prepare(`CREATE TRIGGER reject_test_tag BEFORE INSERT ON inbox_message_tags
        WHEN NEW.tag = X'${hexTag}' BEGIN SELECT RAISE(ABORT, 'Test index failure'); END`).run();
      try {
        await expect(inboxes.send(decentralizedSharedInbox, sending)).rejects.toThrow();
        expect(await db.prepare("SELECT message_id FROM inbox_messages WHERE object_cbor = ?").bind(dagCborEncode(sending.o)).first()).toBeNull();
        expect(await db.prepare("SELECT message_seq FROM inbox_message_tags WHERE tag = ?")
          .bind(sending.t[0]).first()).toBeNull();
      } finally {
        await db.prepare("DROP TRIGGER reject_test_tag").run();
      }
      const id = await inboxes.send(decentralizedSharedInbox, sending);
      expect((await query(decentralizedSharedInbox, { tags: sending.t, schema: {} })).results.map((m) => m.id)).toEqual([id]);
    });
  });
}
