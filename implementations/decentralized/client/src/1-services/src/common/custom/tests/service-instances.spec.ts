import { expect, test } from "vitest";
import { decode as dagCborDecode, encode as dagCborEncode } from "@ipld/dag-cbor";
import { decentralizedTestUsers, useCloudflareTestEnvironment } from "./environment.js";

const environment = useCloudflareTestEnvironment();

test("OAuth codes require approval from the selected account", async () => {
  const account = decentralizedTestUsers[0];
  const redirectUri = "https://client.example/callback";
  const endpoint = "https://localhost:5173/app/oauth/authorize";
  const cookie = `account_${account.accountId}=${account.token}`;
  const headers = {
    Cookie: cookie,
    "X-Graffiti-Account": String(account.accountId),
    "Content-Type": "application/json",
    Origin: "https://localhost:5173",
  };
  const request = (scope: string[], requestHeaders: HeadersInit = headers) =>
    fetch(endpoint, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({ redirect_uri: redirectUri, state: "test-state", scope }),
    });

  const navigation = await fetch(
    `${endpoint}?account=${account.accountId}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    { headers: { Cookie: cookie } },
  );
  expect(navigation.status).toBe(404);

  expect((await request([account.bucketEndpoint], { Cookie: cookie })).status).toBe(401);
  expect((await request([account.bucketEndpoint], {
    ...headers,
    Origin: "https://attacker.example",
  })).status).toBe(403);
  expect((await request([decentralizedTestUsers[1].bucketEndpoint])).status).toBe(403);

  const approval = await request([account.bucketEndpoint]);
  expect(approval.status).toBe(200);
  const { redirectUri: callback } = await approval.json() as { redirectUri: string };
  const code = new URL(callback).searchParams.get("code");
  expect(code).toBeTruthy();
  expect(new URL(callback).searchParams.get("state")).toBe("test-state");

  const exchange = await fetch("https://localhost:5173/app/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ code: code!, redirect_uri: redirectUri }),
  });
  expect(exchange.status).toBe(200);
  expect((await exchange.json()).access_token).toBeTypeOf("string");
});

test("deleting a bucket removes its values and rejects requests to its old URL", async () => {
  const account = decentralizedTestUsers[0];
  const smallKey = crypto.randomUUID();
  const largeKey = crypto.randomUUID();
  const largeValue = new Uint8Array(32 * 1024 + 1).fill(7);
  const authorization = { Authorization: `Bearer ${account.token}` };

  for (const [key, value] of [
    [smallKey, new Uint8Array([1, 2, 3])],
    [largeKey, largeValue],
  ] as const) {
    const response = await fetch(`${account.bucketEndpoint}/value/${key}`, {
      method: "PUT",
      headers: authorization,
      body: value,
    });
    expect(response.status).toBe(201);
  }

  const r2Key = `${account.bucketId}/${largeKey}`;
  expect(await environment.storedR2ObjectExists(r2Key)).toBe(true);

  const deletion = await fetch(
    `https://localhost:5173/app/service-instances/bucket/service/${account.bucketId}`,
    {
      method: "DELETE",
      headers: {
        Cookie: `account_${account.accountId}=${account.token}`,
        "X-Graffiti-Account": String(account.accountId),
      },
    },
  );
  expect(deletion.status).toBe(200);

  expect(await environment.storedR2ObjectExists(r2Key)).toBe(false);
  for (const key of [smallKey, largeKey]) {
    const response = await fetch(`${account.bucketEndpoint}/value/${key}`);
    expect(response.status).toBe(404);
  }
  const batch = await fetch(`${account.bucketEndpoint}/values`, {
    method: "POST",
    headers: { "Content-Type": "application/cbor" },
    body: dagCborEncode({ keys: [smallKey, largeKey], maxValueBytes: largeValue.length }).slice(),
  });
  expect((dagCborDecode(await batch.arrayBuffer()) as { results: { status: number }[] }).results)
    .toEqual([{ status: 404 }, { status: 404 }]);

  const putAfterDeletion = await fetch(`${account.bucketEndpoint}/value/${smallKey}`, {
    method: "PUT",
    headers: authorization,
    body: new Uint8Array([4]),
  });
  expect(putAfterDeletion.status).toBe(404);
});
