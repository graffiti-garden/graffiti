import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { encode } from "@ipld/dag-cbor";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

test("Worker authenticates shared pins and forwards only its service credential", async (t) => {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL("../worker/index.ts", import.meta.url))],
    bundle: true, write: false, platform: "browser", format: "esm", target: "esnext", external: ["cloudflare:workers"],
  });
  const serviceToken = randomBytes(32).toString("hex");
  const calls = [];
  const runtime = new Miniflare({
    script: bundled.outputFiles[0].text, modules: true, compatibilityDate: "2025-12-26",
    bindings: { BASE_HOST: "graffiti.test", SHARED_INBOX_QE_URL: "https://private.test/", SHARED_INBOX_QE_TOKEN: serviceToken },
    d1Databases: { DB: "test-sessions" },
    outboundService: async (request) => {
      calls.push({ url: request.url, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) });
      if (request.url.endsWith("/query")) return new Response(null, { status: 307, headers: { location: "https://elsewhere.test" } });
      return new Response(null, { status: 204 });
    },
  });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  await db.prepare("CREATE TABLE sessions (session_id INTEGER PRIMARY KEY, account_id INTEGER, secret_hash BLOB, last_verified_at INTEGER, kind TEXT)").run();
  const secret = randomBytes(32);
  await db.prepare("INSERT INTO sessions VALUES (1, 37, ?, ?, 'oauth')")
    .bind([...createHash("sha256").update(secret).digest()], Date.now()).run();
  const token = "1." + secret.toString("base64url");
  const body = encode({ ids: ["a".repeat(64)] });
  const request = (operation, auth) => runtime.dispatchFetch("https://graffiti.test/i/shared/qe/v1/" + operation, {
    method: "POST", headers: {
      "content-type": "application/cbor", "x-graffiti-account": "99", cookie: "example=private",
      ...(auth ? { authorization: "Bearer " + auth } : {}),
    }, body,
  });
  for (const [method, op] of [["PUT", "send"], ["POST", "query"], ["POST", "export"]]) {
    const response = await runtime.dispatchFetch("https://graffiti.test/i/shared/" + op, { method, body });
    assert.equal(response.status, 410);
  }
  assert.equal((await request("pin")).status, 401);
  assert.equal((await request("unknown")).status, 404);
  assert.equal(calls.length, 0);
  assert.equal((await request("send", token)).status, 204);
  assert.equal((await request("pin", token)).status, 204);
  assert.deepEqual(calls.map((call) => call.url), ["https://private.test/send", "https://private.test/pin"]);
  assert.equal(calls[0].headers.get("x-graffiti-account"), null);
  assert.equal(calls[1].headers.get("x-graffiti-account"), "37");
  for (const call of calls) {
    assert.equal(call.headers.get("authorization"), "Bearer " + serviceToken);
    assert.equal(call.headers.get("cookie"), null);
    assert.deepEqual(call.body, body);
  }
  assert.equal((await request("query")).status, 502);
  assert.deepEqual(calls.slice(2).map((call) => call.url), ["https://private.test/query"]);
});
