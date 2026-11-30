// Register the cache tests' verification spy before importing its consumers.
import { channelAttestationCacheTests } from "./2-primitives/3-channel-attestations-cache-tests";
import type {
  Graffiti,
  JSONSchema,
  GraffitiLoginEvent,
  GraffitiLogoutEvent,
  GraffitiSession,
} from "@graffiti-garden/api";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import type { RecordKind } from "./3-protocol/3-object-encoding";
import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
  graffitiMediaTests,
} from "@graffiti-garden/api/tests";
import { DecentralizedIdentifiers } from "./1-services/2-dids";
import { Authorization } from "./1-services/1-authorization";
import { StorageBuckets } from "./1-services/3-storage-buckets";
import { Inboxes } from "./1-services/4-inboxes";
import { InboxHistory } from "./3-protocol/4-discovery/inbox-history";
import { discoveryErrorTests } from "./3-protocol/5-discovery-errors-tests";
import { discoveryCursorTests } from "./3-protocol/5-discovery-cursor-tests";
import { Sessions } from "./3-protocol/1-sessions/sessions";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { decode as dagCborDecode, encode as dagCborEncode } from "@ipld/dag-cbor";
import { Handles } from "./3-protocol/2-handles";
import { authorizationTests } from "./1-services/1-authorization-tests";
import { didTests } from "./1-services/2-dids-tests";
import { storageBucketTests } from "./1-services/3-storage-buckets-tests";
import { inboxRetentionTests } from "./1-services/4-inbox-retention-tests";
import { inboxPinTests } from "./1-services/4-inbox-pins-tests";
import { inboxTests, inboxUnitTests } from "./3-protocol/4-discovery/inbox-history-tests";
import { inboxCacheTests } from "./3-protocol/4-discovery/message-store-tests";
import { stringEncodingTests } from "./2-primitives/1-string-encoding-tests";
import { contentAddressesTests } from "./2-primitives/2-content-addresses-tests";
import { channelAttestationTests } from "./2-primitives/3-channel-attestations-tests";
import { allowedAttestationTests } from "./2-primitives/4-allowed-attestations-tests";
import { sessionTests } from "./3-protocol/1-sessions/sessions-tests";
import { handleTests } from "./3-protocol/2-handles-tests";
import { readCacheTests } from "./3-protocol/5-read-cache-tests";
import { publicationPinTests, publicationPinIntegrationTests } from "./3-protocol/5-publication-pin-tests";
import { unpinCleanupTests, unpinCleanupIntegrationTests } from "./3-protocol/5-unpin-cleanup-tests";
import { deletionHintTests } from "./3-protocol/5-deletion-hint-tests";
import { personalInboxPinTests } from "./3-protocol/5-personal-inbox-pin-tests";
import { verificationStateTests } from "./3-protocol/4-discovery/verification-state-tests";
import { objectEncodingTests } from "./3-protocol/3-object-encoding-tests";
import { GraffitiDecentralized } from "./3-protocol/5-graffiti";
import { discoveryAsyncTests } from "./3-protocol/5-discovery-async-tests";
import {
  DecentralizedTestEnvironment,
  decentralizedSharedInbox,
  decentralizedTestUsers,
} from "../test/environment";

// Copy native ESM exports so each test can replace and restore them with spies.
vi.mock("openid-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("openid-client")>(),
}));

vi.mock("./1-services/shared-inbox/transport", async importOriginal => {
  if (process.env.GRAFFITI_TEST_QE_ENDPOINT) return importOriginal();
  return import("../test/shared-transport");
});

describe("GraffitiDecentralized Tests", () => {
  const environment = new DecentralizedTestEnvironment();
  const handles = decentralizedTestUsers.map((user) => user.handle);
  let sessions: GraffitiSession[] = [];
  let sessionMethods: Sessions;
  let handleMethods: Handles;

  beforeAll(async () => {
    await environment.start();

    const dids = new DecentralizedIdentifiers();
    sessionMethods = new Sessions({
      dids,
      authorization: new Authorization(),
      inboxes: new Inboxes(),
      storageBuckets: new StorageBuckets(),
    });
    handleMethods = new Handles({ dids });

    for (const handle of handles) {
      sessions.push(await login(handle));
    }
  });

  afterAll(async () => {
    try {
      for (const session of sessions) {
        await logout(session.actor);
      }
    } finally {
      await environment.stop();
    }
  });

  // Service tests
  didTests();
  storageBucketTests(
    decentralizedTestUsers[0].bucketEndpoint,
    decentralizedTestUsers[0].token,
  );
  inboxTests(
    decentralizedTestUsers[0].inboxEndpoint,
    decentralizedTestUsers[0].token,
  );

  inboxPinTests(environment);
  inboxRetentionTests(environment);

  // Primitive tests
  stringEncodingTests();
  contentAddressesTests();
  channelAttestationTests();
  channelAttestationCacheTests();
  allowedAttestationTests();

  // Protocol tests
  handleTests(handles[0]);
  test("accepts layered Graffiti URL addendums for object and media lookups and deletion", async () => {
    const graffiti = useGraffiti();
    const session = sessions[0];
    const object = await graffiti.post(
      { value: { text: "layered URL" }, channels: [session.actor] },
      session,
    );
    const objectUrl = `${object.url}#first.layer=one?second.layer=one%3Ftwo`;
    expect((await graffiti.get({ url: objectUrl }, {}, { session })).url).toBe(object.url);
    expect((await graffiti.delete(objectUrl, session)).url).toBe(object.url);

    const mediaUrl = await graffiti.postMedia(
      { data: new Blob(["media data"], { type: "text/plain" }), allowed: [] },
      session,
    );
    const layeredMediaUrl = `${mediaUrl}?first.layer=one#second.layer=two?third.layer=three`;
    await expect((await graffiti.getMedia(layeredMediaUrl, {}, { session })).data.text()).resolves.toBe("media data");
    await expect(graffiti.deleteMedia(layeredMediaUrl, session)).resolves.toBeUndefined();
  });

  test("preserves MIME parameters while matching exact types and wildcards", async () => {
    const graffiti = useGraffiti();
    const session = sessions[0];
    const original = new Blob(["image"], { type: 'image/png; label="a,b;c"; custom=abcdef' });
    const url = await graffiti.postMedia({ data: original }, session);
    for (const type of ["image/png", "image/*", "*/*"]) {
      const { data } = await graffiti.getMedia(url, { types: [type], maxBytes: 5 }, { session });
      expect(data.type).toBe(original.type);
      expect(await data.text()).toBe("image");
    }
    await graffiti.deleteMedia(url, session);
  });

  objectEncodingTests();
  readCacheTests(() => useGraffiti(), () => sessions);
  publicationPinIntegrationTests(environment, () => useGraffiti(), () => sessions);
  unpinCleanupIntegrationTests(environment, () => useGraffiti(), () => sessions);

  test("filters encrypted candidates on the multi-channel view and isolates URL lookups from replies", async () => {
    const writer = useGraffiti();
    const reader = useGraffiti();
    const [a, b, other] = Array.from({ length: 3 }, () => crypto.randomUUID());
    const session = sessions[0];
    const object = await writer.post({ value: { n: 9 }, channels: [a, b, other] }, session);
    const reply = await writer.post({ value: { n: 5 }, channels: [object.url] }, session);
    const schema = { properties: {
      channels: { type: "array", minItems: 2 }, value: { properties: { n: { minimum: 7 } } },
    } } as const;
    const found = [];
    for await (const entry of reader.discover([a, b], schema)) {
      if (entry.error) throw entry.error;
      found.push(entry.object);
    }
    expect(found).toEqual([{ ...object, channels: [a, b] }]);
    for await (const entry of reader.discover([a, a], schema)) throw entry.error ?? new Error("Unexpected match");
    expect(await reader.get(object.url, {})).toEqual({ ...object, channels: [] });
    const replies = [];
    for await (const entry of reader.discover([object.url], {})) {
      if (entry.error) throw entry.error;
      replies.push(entry.object.url);
    }
    expect(replies).toEqual([reply.url]);
    await writer.delete(reply.url, session);
    await writer.delete(object.url, session);
  });


  test("encodes the record kind in announcement metadata", async () => {
    const writer = useGraffiti();
    const session = sessions[0];
    const object = await writer.post({ value: { text: "rollout check" }, channels: [], allowed: [] }, session);
    const { personalInbox } = sessionMethods.resolveSession(session);
    const inboxes = new InboxHistory();
    const messages = [];
    for await (const message of inboxes.query(personalInbox.serviceEndpoint,
      [new TextEncoder().encode(object.url)], {}, personalInbox.token)) {
      messages.push(message);
    }
    expect(messages).toHaveLength(1);
    const metadata = dagCborDecode(messages[0].m.m);
    expect(metadata).toHaveProperty("r", 0);
    expect(metadata).not.toHaveProperty("kind");
    const read = useGraffiti().get(object.url, {}, { session });
    await expect(read).resolves.toEqual(object);
    await writer.delete(object.url, session);
  });

  test("keeps new media records separate from ordinary objects", async () => {
    const graffiti = useGraffiti();
    const session = sessions[0];
    const url = await graffiti.postMedia({ data: new Blob(["image"]) }, session);
    await expect(graffiti.get(url, {}, { session })).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    await expect(graffiti.delete(url, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe("image");
    await graffiti.deleteMedia(url, session);
  });

  test("accepts legacy records but cannot turn a new post into an alias of old media", async () => {
    // Produce the pre-kind wire format, including its original inbox metadata.
    class LegacyWriter extends GraffitiDecentralized {
      protected override postRecord<Schema extends JSONSchema>(
        _kind: RecordKind | undefined,
        ...args: Parameters<typeof Graffiti.prototype.post<Schema>>
      ) {
        return super.postRecord<Schema>(undefined, ...args);
      }
    }
    const legacy = new LegacyWriter({ defaultInboxEndpoints: [decentralizedSharedInbox] });
    const graffiti = useGraffiti();
    const session = sessions[0];
    const object = await legacy.post({ value: { text: "old note" }, channels: [] }, session);
    const url = await legacy.postMedia({ data: new Blob(["old image"]), allowed: [] }, session);
    expect(await graffiti.get(object.url, {}, { session })).toEqual(object);
    expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe("old image");

    // Legacy backing objects remain accessible. Copying their storage key into
    // a new object must not grant a second route to the same file's bytes.
    const descriptor = await graffiti.get(url, {}, { session });
    const fake = await graffiti.post({
      value: { ...descriptor.value, kind: "media" }, channels: [],
    }, session);
    await expect(graffiti.getMedia(fake.url, {}, { session })).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    await expect(graffiti.deleteMedia(fake.url, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(await graffiti.get(fake.url, {}, { session })).toEqual(fake);
    expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe("old image");
    await graffiti.delete(fake.url, session);
    await graffiti.delete(object.url, session);
    await graffiti.deleteMedia(url, session);
  });

  const useGraffiti = () =>
    new GraffitiDecentralized({
      defaultInboxEndpoints: [decentralizedSharedInbox],
    });
  // @ts-ignore
  graffitiCRUDTests(
    useGraffiti,
    () => sessions[0],
    () => sessions[1],
  );
  graffitiMediaTests(
    useGraffiti,
    () => sessions[0],
    () => sessions[1],
  );
  graffitiDiscoverTests(
    useGraffiti,
    () => sessions[0],
    () => sessions[1],
  );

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

  test("login state belongs to an explicit request, not restored sessions", async () => {
    const actor = sessions[1].actor;
    const restored = new Sessions({
      dids: new DecentralizedIdentifiers(),
      authorization: new Authorization(),
      inboxes: new Inboxes(),
      storageBuckets: new StorageBuckets(),
    });
    const restoredEvents: GraffitiLoginEvent["detail"][] = [];
    restored.sessionEvents.addEventListener("login", (event) => {
      restoredEvents.push((event as GraffitiLoginEvent).detail);
    });
    await new Promise<void>((resolve) =>
      restored.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }));
    expect(restoredEvents.some((detail) => !detail.error && detail.session.actor === actor)).toBe(true);
    expect(restoredEvents.every((detail) => !("state" in detail))).toBe(true);

    const selected = new Promise<GraffitiLoginEvent["detail"]>((resolve) =>
      restored.sessionEvents.addEventListener("login", (event) =>
        resolve((event as GraffitiLoginEvent).detail), { once: true }));
    await restored.login(actor, restored.loginAttempts.begin("selected-account"));
    expect((await selected).state).toBe("selected-account");

    await logout(actor);
    const completed = new Promise<GraffitiLoginEvent["detail"]>((resolve) => {
      const listener = (event: Event) => {
        const detail = (event as GraffitiLoginEvent).detail;
        if (detail.session?.actor !== actor) return;
        sessionMethods.sessionEvents.removeEventListener("login", listener);
        resolve(detail);
      };
      sessionMethods.sessionEvents.addEventListener("login", listener);
    });
    sessions[1] = await login(handles[1], "fresh-authorization");
    expect((await completed).state).toBe("fresh-authorization");
  });

  // How to log in/out vvv
  async function login(handle: string, state?: string) {
    const actor = await handleMethods.handleToActor(handle);

    return await new Promise<GraffitiSession>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timeout);
        sessionMethods.sessionEvents.removeEventListener("login", listener);
      };
      const listener = (e: unknown) => {
        if (!(e instanceof CustomEvent)) return;
        const detail = e.detail as GraffitiLoginEvent["detail"];
        if (detail.session?.actor !== actor) return;
        cleanup();
        if (detail.error) {
          reject(detail.error);
        } else {
          resolve(detail.session);
        }
      };
      sessionMethods.sessionEvents.addEventListener("login", listener);

      timeout = setTimeout(
        () => {
          cleanup();
          reject(new Error("Authorization timed out"));
        },
        30 * 1000,
      );

      void sessionMethods.login(actor, sessionMethods.loginAttempts.begin(state));
    });
  }

  async function logout(actor: string) {
    return await new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      const cleanup = () => {
        clearTimeout(timeout);
        sessionMethods.sessionEvents.removeEventListener("logout", listener);
      };
      const listener = (e: unknown) => {
        if (!(e instanceof CustomEvent)) return;
        const detail = e.detail as GraffitiLogoutEvent["detail"];
        if (detail.actor !== actor) return;
        cleanup();

        if (detail.error) {
          reject(detail.error);
        } else {
          resolve();
        }
      };
      sessionMethods.sessionEvents.addEventListener("logout", listener);

      timeout = setTimeout(
        () => {
          cleanup();
          reject(new Error("Logout timed out"));
        },
        30 * 1000,
      );

      void sessionMethods.logout(actor);
    });
  }
});

authorizationTests();
inboxUnitTests();
discoveryCursorTests();
discoveryErrorTests();
publicationPinTests();
personalInboxPinTests();
deletionHintTests();
unpinCleanupTests();
sessionTests();

inboxCacheTests();
verificationStateTests();

discoveryAsyncTests();
