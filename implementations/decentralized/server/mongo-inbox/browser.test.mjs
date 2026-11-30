import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { basename } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decode } from "@ipld/dag-cbor";
import { build } from "esbuild";
import { MongoClient } from "mongodb";
import { chromium } from "playwright";
import { inboxHttpServer } from "./server.mjs";
import { SharedInboxStore } from "./store.mjs";

const uri = process.env.TEST_MONGODB_URI;
test("Chromium encrypts, filters and opens shared projections against MongoDB", { skip: !uri }, async (t) => {
  const client = new MongoClient(uri);
  const db = client.db("graffiti_browser_test_" + randomUUID().replaceAll("-", ""));
  const store = new SharedInboxStore(db);
  const token = randomBytes(32).toString("hex");
  const service = inboxHttpServer(store, token);
  t.after(async () => {
    if (service.listening) await new Promise(resolve => service.close(resolve));
    try { await db.dropDatabase(); } finally { await client.close(); }
  });
  await store.initialize();
  service.listen(0, "127.0.0.1");
  await once(service, "listening");

  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../../client/src/1-services/shared-inbox/transport.ts", import.meta.url))],
    bundle: true, splitting: true, write: false, outdir: "browser-build", platform: "browser", format: "esm",
  });
  const files = new Map(bundle.outputFiles.map(file => ["/" + basename(file.path), file.contents]));
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [];
  const scripts = [];
  await page.route("https://graffiti.test/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body:
      '<script type="module">import * as inbox from "/transport.js"; window.inbox = inbox;</script>' });
    if (files.has(path)) {
      scripts.push(path);
      return route.fulfill({ contentType: "text/javascript", body: Buffer.from(files.get(path)) });
    }
    const body = route.request().postDataBuffer();
    const operation = path.split("/").pop();
    requests.push({ operation, body });
    const response = await fetch("http://127.0.0.1:" + service.address().port + "/" + operation, {
      method: "POST", headers: { "content-type": "application/cbor", authorization: "Bearer " + token }, body,
    });
    await route.fulfill({ status: response.status, contentType: response.headers.get("content-type"),
      body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.goto("https://graffiti.test/");
  await page.waitForFunction(() => window.inbox !== undefined);
  const url = "https://objects.example/owner-only-url-692dc";
  const channel = "secret-channel-80d271e96afa";
  const endpoint = "https://graffiti.test/i/shared";
  const options = { channel, url, endpoint };
  const direct = await page.evaluate(async ({ url, endpoint }) => {
    const lookup = { url };
    const message = { o: { actor: "did:example:alice", channels: [], url, value: { title: "sensitive-text-68c81" } },
      m: Uint8Array.of(1), t: [] };
    const id = await window.inbox.sendSharedProjection(endpoint, lookup, message);
    const result = await window.inbox.readSharedProjection(endpoint, lookup, {}, 0);
    return { id, read: result.messages[0].id };
  }, options);
  assert.equal(direct.read, direct.id);
  assert.deepEqual(requests.map(r => r.operation), ["send", "query"]);
  assert.ok(scripts.every(path => !path.startsWith("/explicit-")));
  const result = await page.evaluate(async ({ url, channel, endpoint }) => {
    const lookup = { channel };
    const send = (value, suffix) => window.inbox.sendSharedProjection(endpoint, lookup, {
      o: { actor: "did:example:alice", channels: [], url: url + "/" + suffix, value }, t: [], m: Uint8Array.of(2),
    });
    const profile = await send({ "private.field": "secret-profile-caae", stamp: 173.5 }, 1);
    const post = await send({ kind: "post", stamp: 174 }, 2);
    await send({ kind: "post", stamp: -0.125 }, 3);
    await send({ kind: "other" }, 4);
    const read = async (properties, required = Object.keys(properties)) => {
      const schema = { properties: { value: { properties, required } } };
      const page = await window.inbox.readSharedProjection(endpoint, lookup, schema, 0);
      return page.messages.map(m => m.id);
    };
    return { profile, post, exact: await read({ "private.field": { const: "secret-profile-caae" } }),
      numeric: await read({ stamp: { type: "number", minimum: 173.5 } }),
      later: await read({ stamp: { type: "number", exclusiveMinimum: 173.5 } }),
      negative: await read({ stamp: { type: "number", maximum: -0.125 } }),
      exists: await read({ "private.field": {} }),
      wrong: (await window.inbox.readSharedProjection(endpoint, { channel: channel + "other" }, {}, 0)).messages.length };
  }, options);
  assert.deepEqual(result.exact, [result.profile]);
  assert.deepEqual(result.exists, [result.profile]);
  assert.deepEqual(result.numeric, [result.profile, result.post]);
  assert.deepEqual(result.later, [result.post]);
  assert.equal(result.negative.length, 1);
  assert.equal(result.wrong, 0);
  assert.ok(scripts.some(path => path.startsWith("/explicit-")));

  for (const { body } of requests) {
    for (const secret of [url, channel, "did:example:alice", "sensitive-text-68c81", "private.field", "secret-profile-caae"]) {
      assert.equal(body.includes(Buffer.from(secret)), false);
    }
  }
  const send = requests.find(r => r.operation === "send" && "graffiti.shared.message.v1:" + decode(r.body).id === result.profile);
  const { scope, envelope } = decode(send.body);
  // Untrusted inbox entries must not block later valid messages.
  const corrupt = envelope.slice();
  corrupt[corrupt.length - 1] ^= 1;
  await store.handle("send", { scope, id: "a".repeat(64), envelope: corrupt, rows: [] });
  const after = await page.evaluate(async ({ endpoint, channel, url }) => {
    const lookup = { channel };
    const id = await window.inbox.sendSharedProjection(endpoint, lookup, {
      o: { actor: "did:example:alice", channels: [], url, value: {} }, t: [], m: Uint8Array.of(3),
    });
    const next = await window.inbox.readSharedProjection(endpoint, lookup, {}, 4);
    return { id, ids: next.messages.map(m => m.id), after: next.after };
  }, options);
  assert.deepEqual(after.ids, [after.id]);
  assert.equal(after.after, 6);
});
