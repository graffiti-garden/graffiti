import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { createTestHarness } from "wrangler";

const server = createTestHarness({ workers: [{ configPath: "./wrangler.toml" }] });
const origin = "https://graffiti.actor";
const password = "A local test passphrase.";
let worker;

before(async () => {
  await server.listen();
  worker = server.getWorker();
  await worker.applyD1Migrations("DB");
});
after(() => server.close());

// Give each test its own IP rate limit.
let client = 0;
beforeEach(() => {
  client++;
});

function post(path, data, headers = {}) {
  return worker.fetch(origin + "/app/" + path, {
    method: "POST",
    headers: {
      origin,
      "Content-Type": "application/json",
      "CF-Connecting-IP": `192.0.2.${client}`,
      ...headers,
    },
    body: JSON.stringify(data),
  });
}

function cookie(response, name) {
  const value = response.headers.getSetCookie().find((c) => c.startsWith(name + "="));
  assert.ok(value);
  return value.split(";")[0];
}

test("password signup and login use the existing browser sessions", async () => {
  const signup = await post("password/register", { localName: "alice", password });
  assert.equal(signup.status, 200);
  assert.equal(signup.headers.getSetCookie().length, 1);
  const { accountId } = await signup.json();
  const other = await post("password/register", { localName: "alex", password });
  const otherId = (await other.json()).accountId;
  const existing = cookie(other, "account_" + otherId);
  const challenge = await worker.fetch(origin + "/app/webauthn/authenticate/challenge");
  const login = await post("password/login", {
    handle: "@Alice.Graffiti.Actor", password,
  }, { cookie: existing + "; " + cookie(challenge, "session") });
  assert.deepEqual(await login.json(), { accountId });
  assert.equal(cookie(login, "session"), "session=");
  const accounts = await worker.fetch(origin + "/app/webauthn/accounts", {
    headers: { cookie: cookie(login, "account_" + accountId) + "; " + existing },
  });
  assert.deepEqual((await accounts.json()).accounts, [
    { id: accountId, handle: "alice.graffiti.actor" },
    { id: otherId, handle: "alex.graffiti.actor" },
  ]);
});

test("a full handle fits at the signup request size limit", async () => {
  const localName = "long";
  const overhead = Buffer.byteLength(JSON.stringify({ localName, password: "" }));
  const password = "test".padEnd(8192 - overhead, "x");
  const signup = await post("password/register", { localName, password });
  assert.equal(signup.status, 200);

  const handle = `${localName}.graffiti.actor`;
  const login = await post("password/login", { handle, password });
  assert.equal(login.status, 200);
  assert.deepEqual(await login.json(), await signup.json());
});

test("a passkey retry and password fallback share the reserved handle and account", async () => {
  const handle = { localName: "bob" };
  const first = await post("webauthn/register/challenge", handle);
  const session = { cookie: cookie(first, "session") };
  const retry = await post("webauthn/register/challenge", handle, session);
  const { user } = await first.json();
  assert.equal((await retry.json()).user.id, user.id);

  const signup = { ...handle, password };
  assert.equal((await post("password/register", signup)).status, 409);
  const result = await post("password/register", signup, session);
  assert.equal((await result.json()).accountId, Number(Buffer.from(user.id, "base64url")));
  assert.equal(cookie(result, "session"), "session=");
  assert.equal((await post("password/register", signup)).status, 409);
  const { DB } = await worker.getEnv();
  const pending = await DB.prepare("SELECT 1 FROM sessions WHERE account_id = -1").first();
  assert.equal(pending, null);
});

test("password login follows a changed handle and preserves case in custom paths", async () => {
  const { DB } = await worker.getEnv();
  const signup = await post("password/register", { localName: "fran", password });
  const { accountId } = await signup.json();
  await DB.prepare("UPDATE handles SET identifier = ? WHERE account_id = ?")
    .bind("did:web:example.com:Fran.graffiti.actor", accountId).run();

  const login = (handle) => post("password/login", { handle, password });
  assert.equal((await login("fran")).status, 401);
  assert.equal((await login("example.com:fran.graffiti.actor")).status, 401);
  const result = await login("@EXAMPLE.com:Fran.graffiti.actor");
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { accountId });
});

test("login failures do not disclose whether the account has a password", async () => {
  const { DB } = await worker.getEnv();
  await DB.prepare("INSERT INTO accounts (account_id, created_at) VALUES (100, 0)").run();
  await DB.prepare("INSERT INTO handles (identifier, account_id, created_at) VALUES ('carol', 100, 0)").run();
  const signup = await post("password/register", { localName: "dana", password });
  assert.equal(signup.status, 200);
  for (const handle of ["carol", "dana", "unknown"]) {
    const result = await post("password/login", { handle, password: "wrong password" });
    assert.equal(result.status, 401);
    assert.equal(await result.text(), "Incorrect handle or password.");
    assert.equal(result.headers.has("Set-Cookie"), false);
  }
});

test("registration rejects cross-origin requests and weak passwords", async () => {
  const data = { localName: "eve", password };
  const foreign = await post("password/register", data, { origin: "https://example.net" });
  assert.equal(foreign.status, 403);
  for (const password of ["too short", "1234567890123456"]) {
    const result = await post("password/register", { ...data, password });
    assert.equal(result.status, 400);
  }
});
