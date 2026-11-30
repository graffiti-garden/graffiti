import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { decode, encode } from "@ipld/dag-cbor";
import { Binary, MongoClient } from "mongodb";
import { tsImport } from "tsx/esm/api";
const { ExplicitEncryption } = await tsImport("../../client/src/1-services/shared-inbox/explicit.ts", import.meta.url);
import { SharedInboxStore } from "./store.mjs";
import { inboxHttpServer } from "./server.mjs";

const uri = process.env.TEST_MONGODB_URI;

test("browser Queryable Encryption and shared inbox on a replica set", { skip: !uri }, async (t) => {
  const client = new MongoClient(uri, { monitorCommands: true });
  const db = client.db("graffiti_qe_test_" + randomUUID().replaceAll("-", ""));
  const store = new SharedInboxStore(db);
  const crypto = await ExplicitEncryption.open(randomBytes(96));
  const token = randomBytes(32).toString("hex");
  const service = inboxHttpServer(store, token);
  t.after(async () => {
    crypto.close();
    if (service.listening) await new Promise((resolve) => service.close(resolve));
    try { await db.dropDatabase(); } finally { await client.close(); }
  });
  await store.initialize();
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const post = async (operation, input, account, credential = token) => {
    const response = await fetch("http://127.0.0.1:" + service.address().port + "/" + operation, {
      method: "POST",
      headers: { "content-type": "application/cbor", authorization: "Bearer " + credential,
        ...(account ? { "x-graffiti-account": String(account) } : {}) },
      body: encode(input),
    });
    const body = response.ok && response.status !== 204
      ? decode(new Uint8Array(await response.arrayBuffer())) : await response.text();
    return { status: response.status, body };
  };
  const scope = randomBytes(32).toString("hex");

  assert.equal((await post("keys", { scope }, undefined, "wrong")).status, 401);
  assert.deepEqual((await post("keys", { scope })).body, { keys: null });
  const candidates = [crypto.createKeys(), crypto.createKeys()];
  const winners = await Promise.all(candidates.map((keys) => post("keys", { scope, keys })));
  assert.deepEqual(winners[0].body, winners[1].body);
  assert.ok(candidates.some((pair) => Buffer.from(pair[0]).equals(winners[0].body.keys[0])));
  crypto.useKeys(winners[0].body.keys);
  const term = (value) => ({ term: crypto.term(value, false) });
  const number = (path, value) => ({ ...term(path), n: crypto.number(value) });
  const eq = (value) => ({ eq: crypto.term(value, true) });
  const range = (path, op, value) => ({ range: { term: crypto.term(path, true), op, value: crypto.bound(op, value) } });
  const message = (rows) => ({
    scope, id: randomBytes(32).toString("hex"), envelope: randomBytes(48), rows,
  });
  const a = message([term("profile"), number("time", 3.5), number("weight", 120)]);
  const b = message([term("post"), number("time", -2)]);
  const c = message([term("post"), term("pinned"), number("time", 4)]);
  const empty = message([]);
  const query = async (filter, after = 0, limit = 50) => {
    const response = await post("query", { scope, after, filter, limit });
    assert.equal(response.status, 200, String(response.body));
    return response.body;
  };
  const ids = async (filter) => (await query(filter)).results.map((entry) => entry.id);

  // Concurrent retries must not allocate extra entries or sequences, even
  // when both requests are the very first send and collection DDL is in flight.
  const sends = await Promise.all([post("send", a), post("send", a)]);
  assert.deepEqual(sends.map((x) => x.status).sort(), [200, 201]);
  for (const m of [b, c, empty]) assert.equal((await post("send", m)).status, 201);
  assert.deepEqual(await ids(eq("profile")), [a.id]);
  assert.deepEqual(await ids(range("time", "$gte", 3.5)), [a.id, c.id]);
  assert.deepEqual(await ids(range("time", "$gt", 3.5)), [c.id]);
  assert.deepEqual(await ids(range("time", "$lt", 0)), [b.id]);
  assert.deepEqual(await ids(range("time", "$lte", -2)), [b.id]);
  assert.deepEqual(await ids(range("time", "$gt", 5)), []);
  assert.deepEqual(await ids({ and: [eq("post"), { not: eq("pinned") }] }), [b.id]);
  assert.deepEqual(await ids({ not: { or: [eq("profile"), eq("post")] } }), [empty.id]);
  assert.deepEqual(await ids({ or: [eq("post"), range("time", "$gte", 3.5)] }), [a.id, b.id, c.id]);
  const first = await query(true, 0, 2);
  const second = await query(true, first.after, 2);
  assert.deepEqual(first.results.map((m) => m.seq), [1, 2]);
  assert.deepEqual(second.results.map((m) => m.seq), [3, 4]);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.equal((await query(eq("absent"))).after, 4);

  const schema = await store.prepare(scope);
  const plan = await db.command({ explain: {
    find: schema.name, filter: { term: new Binary(eq("profile").eq, 6), seq: { $gt: 0, $lte: 4 } },
    sort: { seq: 1 }, hint: { __safeContent__: 1 }, projection: { seq: 1, _id: 0 },
    encryptionInformation: schema.encryptionInformation,
  }, verbosity: "executionStats" });
  assert.equal(plan.executionStats.totalKeysExamined, 1);
  assert.equal(plan.executionStats.totalDocsExamined, 1);

  // The server must reject a broken QE row without committing an envelope or
  // advancing the counter. These are public synthetic test data.
  const broken = message([term("unused"), { term: Uint8Array.of(11, 0, 0, 0, 0, 0) }]);
  await assert.rejects(store.handle("send", broken));
  assert.equal(await db.collection("messages").countDocuments({ _id: broken.id }), 0);
  assert.equal((await query(true)).after, 4);
  assert.equal((await post("pin", { ids: [a.id] })).status, 401);
  assert.equal((await post("pin", { ids: [a.id, broken.id] }, 3)).status, 404);
  assert.equal(await db.collection("pins").countDocuments(), 0);
  const pins = await Promise.all([3, 3, 4, 3].map((account) => post("pin", { ids: [a.id] }, account)));
  assert.ok(pins.every((pin) => pin.status === 204));
  assert.equal((await db.collection("messages").findOne({ _id: a.id })).pinCount, 2);
  await db.collection("messages").updateOne({ _id: a.id }, { $set: { expires: new Date(0) } });
  await post("unpin", { ids: [a.id] }, 3);
  await store.collectExpired();
  assert.deepEqual(await ids(eq("profile")), [a.id]);
  await post("unpin", { ids: [a.id] }, 4);
  assert.deepEqual(await ids(eq("profile")), []);
  assert.equal((await post("pin", { ids: [a.id] }, 3)).status, 404);
  await store.collectExpired();
  assert.equal(await db.collection(schema.name).countDocuments({ seq: 1 }), 0);
  assert.equal((await post("send", a)).status, 201);
  assert.deepEqual((await query(eq("profile"), 4)).results.map((entry) => entry.seq), [5]);

  const urlScope = randomBytes(32).toString("hex");
  const urlAnnouncement = { ...message([]), scope: urlScope };
  const urlQuery = (filter) => post("query", { scope: urlScope, after: 0, filter });
  assert.deepEqual((await urlQuery(true)).body.results, []);
  assert.equal((await post("send", urlAnnouncement)).status, 201);
  assert.deepEqual((await post("keys", { scope: urlScope })).body, { keys: null });
  assert.deepEqual((await urlQuery(true)).body.results.map((m) => m.id), [urlAnnouncement.id]);
  assert.deepEqual((await urlQuery(eq("profile"))).body.results, []);
  assert.deepEqual((await urlQuery({ not: eq("profile") })).body.results.map((m) => m.id), [urlAnnouncement.id]);
  assert.equal((await db.listCollections({ name: { $regex: urlScope } }).toArray()).length, 0);
  await db.collection("messages").updateOne({ _id: urlAnnouncement.id }, { $set: { expires: new Date(0) } });
  await store.collectExpired();
  assert.equal((await urlQuery(true)).body.results.length, 0);
  assert.equal((await post("keys", { scope: urlScope, keys: winners[0].body.keys })).status, 200);
  assert.equal((await post("send", { ...message([term("profile")]), scope: urlScope })).status, 201);
  assert.equal((await urlQuery(eq("profile"))).body.results[0].seq, 2);

  // The service gets opaque terms. Verify a conjunction can choose a rare
  // value over the first, ubiquitous structural fact on a populated channel.
  const common = term("ubiquitous");
  for (let i = 0; i < 128; i++) await store.handle("send", message([common]));
  const rare = message([common, term("rare")]);
  await store.handle("send", rare);
  const conjunction = { and: [eq("ubiquitous"), eq("rare")] };
  const sortedIndexScans = [];
  const trace = ({ command }) => {
    if (command.find === schema.name && command.sort?.seq) sortedIndexScans.push(command.filter.term.value());
  };
  client.on("commandStarted", trace);
  assert.deepEqual(await ids(conjunction), [rare.id]);
  client.off("commandStarted", trace);
  assert.equal(sortedIndexScans.length, 1);
  assert.ok(Buffer.from(sortedIndexScans[0]).equals(conjunction.and[1].eq));
});
