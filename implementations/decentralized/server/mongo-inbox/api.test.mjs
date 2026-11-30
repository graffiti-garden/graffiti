import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Binary, MongoClient } from "mongodb";
import { SharedInboxStore } from "./store.mjs";
import { inboxHttpServer } from "./server.mjs";

const uri = process.env.TEST_MONGODB_URI;
test("Graffiti post, discover, get and delete through the Worker and MongoDB", { skip: !uri }, async (t) => {
  const client = new MongoClient(uri, { monitorCommands: true });
  let rangeQueries = 0;
  client.on("commandStarted", ({ commandName, command }) => {
    const bound = command.filter?.n?.$gte;
    if (commandName === "find" && bound instanceof Binary && bound.sub_type === Binary.SUBTYPE_ENCRYPTED) {
      rangeQueries++;
    }
  });
  const db = client.db("graffiti_api_test_" + randomUUID().replaceAll("-", ""));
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

  // This fixture exercises the same public API scenario as the ordinary client
  // suite, with its DIDs and sessions and a real encrypted shared inbox.
  const cwd = fileURLToPath(new URL("../../client/", import.meta.url));
  const load = createRequire(new URL("../../client/package.json", import.meta.url));
  const vitest = join(dirname(load.resolve("vitest/package.json")), "vitest.mjs");
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [
      vitest, "run", "-t", "filters encrypted candidates on the multi-channel view",
    ], { cwd, env: { ...process.env, GRAFFITI_TEST_QE_ENDPOINT: "http://127.0.0.1:" + service.address().port,
      GRAFFITI_TEST_QE_TOKEN: token, NO_COLOR: "1" }, timeout: 90_000 });
    assert.match(stdout.replace(/\u001b\[[\d;]*m/g, ""), /1 passed/);
  } catch (error) {
    throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join("\n"), { cause: error });
  }
  // The schema also uses the caller's visible channels. Its numeric
  // predicate must still reach MongoDB as an encrypted range query.
  assert.ok(rangeQueries > 0);
  assert.ok(await db.collection("messages").countDocuments({ rowCount: { $gt: 0 } }) > 0);
});
