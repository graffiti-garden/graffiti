import { useCloudflareTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "../../../common/custom/tests/environment.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { randomBytes } from "@noble/hashes/utils.js";
import type { JSONSchema } from "@graffiti-garden/api";
import { compileGraffitiObjectSchema } from "@graffiti-garden/api/utilities";
import { Inboxes } from "../index.js";
import { cborResponse, inboxUrl, message, queryPage } from "./inbox-page.js";

describe("Inbox HTTP API", () => {
  const environment = useCloudflareTestEnvironment();
  const { inboxEndpoint, token: inboxToken } = decentralizedTestUsers[0];
  test.each([inboxEndpoint, decentralizedSharedInbox])(
    "keeps URL and channel lookup keys distinct at %s",
    async (endpoint) => {
      const inbox = new Inboxes();
      const url = `graffiti:${crypto.randomUUID()}`;
      const channel = crypto.randomUUID();
      const object = { url, actor: "did:example:author", channels: [channel], value: {} };
      const payload = Uint8Array.of(255, 0);
      const byUrl = await inbox.send(endpoint, object, payload);
      const byChannel = await inbox.send(
        endpoint,
        { ...object, url: `${url}-2`, channels: [url] },
        payload,
      );
      const ids = async (query: Parameters<Inboxes["query"]>[1]) =>
        (await Array.fromAsync(inbox.query(endpoint, query, { token: inboxToken }))).map(
          (message) => message.messageId,
        );

      expect(await ids({ url, schema: {} })).toEqual([byUrl]);
      expect(await ids({ channels: [url], schema: {} })).toEqual([byChannel]);
      expect(await ids({ channels: [channel, "missing"], schema: {} })).toEqual([byUrl]);
      const schema = { properties: { value: { required: ["missing"] } } } as const;
      expect(await ids({ url, schema })).toEqual([]);
      expect(await ids({ channels: [channel], schema })).toEqual([]);
    },
  );

  test("indexes complete fields beside a large image and keeps filtering on them", async () => {
    const sender = new Inboxes();
    const channel = crypto.randomUUID();
    const image = new Blob([new Uint8Array(8 * 1024 * 1024)]);
    const send = (score: number) => sender.send(decentralizedSharedInbox, {
      url: `graffiti:${crypto.randomUUID()}`,
      actor: "did:example:author",
      channels: [channel],
      value: { attachment: { image }, details: { score } },
    }, Uint8Array.of(1));
    const match = await send(10);
    await send(1);

    // A different device can use the index without having seen the post.
    const value = {
      required: ["attachment", "details"],
      properties: { details: { properties: { score: { minimum: 5 } } } },
    };
    const results = await Array.fromAsync(new Inboxes().query(decentralizedSharedInbox, {
      channels: [channel], schema: { properties: { value } },
    }));
    expect(results.map(message => message.messageId)).toEqual([match]);
  });

  test("filters by type and date-time range in the inbox", async () => {
    const inbox = new Inboxes();
    const channels = [crypto.randomUUID()];
    const start = "2026-01-01T00:00:00Z";
    const send = (type: string, published: string | number) => inbox.send(decentralizedSharedInbox, {
      url: `graffiti:${crypto.randomUUID()}`,
      actor: "did:example:author",
      channels,
      value: { type, published },
    }, Uint8Array.of(1));
    const match = await send("Note", "2025-12-31T19:00:00-05:00");
    await send("Note", "2026-01-01T00:30:00+01:00");
    await send("Note", "2026-02-01T00:00:00Z");
    await send("Like", start);
    await send("Note", Date.parse(start));

    const published = {
      type: "string", format: "date-time",
      formatMinimum: start, formatExclusiveMaximum: "2026-02-01T00:00:00Z",
    } as const;
    const value = { properties: { type: { const: "Note" }, published } };
    const results = await Array.fromAsync(inbox.query(decentralizedSharedInbox, {
      channels, schema: { properties: { value } },
    }));
    expect(results.map(message => message.messageId)).toEqual([match]);
  });

  test("bounds the stored value without ruling out a match on an omitted field", async () => {
    const inbox = new Inboxes();
    const url = `graffiti:${crypto.randomUUID()}`;
    const value = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`field${i}`, i]));
    const id = await inbox.send(decentralizedSharedInbox, {
      url, actor: "did:example:author", channels: [], value,
    }, Uint8Array.of(1));

    const db = await environment.database();
    const stored = await db.prepare("SELECT object_cbor FROM inbox_messages WHERE message_id = ?")
      .bind(id).first<number[]>("object_cbor");
    const index = dagCborDecode<{ value: object }>(new Uint8Array(stored!));
    expect(dagCborEncode(index.value).length).toBeLessThanOrEqual(1024);

    const schema = { not: { properties: { value: { maxProperties: 9999 } } } };
    const results = await Array.fromAsync(inbox.query(decentralizedSharedInbox, { url, schema }));
    expect(results.map(message => message.messageId)).toEqual([id]);
  });

  test("body cursors preserve authorization, expiry and rate limits", async () => {
    const headers = {
      "Content-Type": "application/cbor",
      Authorization: `Bearer ${inboxToken}`,
    };
    const initial = await fetch(`${inboxEndpoint}/query`, {
      method: "POST", headers,
      body: dagCborEncode({ tags: [randomBytes()], schema: {} }).slice(),
    });
    expect(initial.status).toBe(200);
    const { cursor } = dagCborDecode(await initial.arrayBuffer()) as { cursor: string };
    const limited = await fetch(`${inboxEndpoint}/query`, {
      method: "POST", headers,
      body: dagCborEncode({ cursor }).slice(),
    });
    expect(limited.status).toBe(429);
    const decoded = dagCborDecode(Buffer.from(cursor, "base64url")) as
      Record<string, unknown>;
    // Cleanup invalidates old histories, even before their age limit.
    const { version, ...legacy } = decoded;
    const oldCursor = Buffer.from(dagCborEncode({ ...legacy, waitTil: 0 })).toString("base64url");
    const beforeMigration = Buffer.from(dagCborEncode({ ...decoded, version: 2, waitTil: 0 })).toString("base64url");
    const expired = Buffer.from(dagCborEncode({ ...decoded, createdAt: 0, waitTil: 0 }))
      .toString("base64url");
    for (const [body, status] of [
      [{ cursor: "invalid-cursor" }, 410],
      [{ cursor: oldCursor }, 410],
      [{ cursor: beforeMigration }, 410],
      [{ cursor: expired }, 410],
      [{ cursor: "" }, 400],
      [{ unexpected: true }, 400],
    ] as const) {
      const response = await fetch(`${inboxEndpoint}/query`, {
        method: "POST", headers,
        body: dagCborEncode(body).slice(),
      });
      expect(response.status).toBe(status);
    }
    expect(version).toBe(3);
    const unauthorized = await fetch(`${inboxEndpoint}/query`, {
      method: "POST", headers: { ...headers, Authorization: "Bearer invalid-token" },
      body: dagCborEncode({ cursor }).slice(),
    });
    expect(unauthorized.status).toBe(401);
    const forbidden = await fetch(`${inboxEndpoint}/query`, {
      method: "POST", headers: { "Content-Type": "application/cbor" },
      body: dagCborEncode({ tags: [randomBytes()], schema: {} }).slice(),
    });
    expect(forbidden.status).toBe(403);
  });

  test("export body cursors preserve expiry and rate limits", async () => {
    const headers = {
      "Content-Type": "application/cbor",
      Authorization: `Bearer ${inboxToken}`,
    };
    const encodeCursor = (createdAt: number, waitTil: number, version: number | null = 3) =>
      Buffer.from(dagCborEncode({ ...(version === null ? {} : { version }), sinceSeq: 0, createdAt, waitTil })).toString("base64url");
    for (const [body, status] of [
      [{ cursor: "invalid-cursor" }, 410],
      [{ cursor: encodeCursor(Date.now(), 0, null) }, 410],
      [{ cursor: encodeCursor(Date.now(), 0, 2) }, 410],
      [{ cursor: encodeCursor(0, 0) }, 410],
      [{ cursor: encodeCursor(Date.now(), Date.now() + 60_000) }, 429],
      [{ cursor: "" }, 400],
      [{ cursor: 3 }, 400],
      [null, 400],
    ] as const) {
      const response = await fetch(`${inboxEndpoint}/export`, {
        method: "POST", headers, body: dagCborEncode(body).slice(),
      });
      expect(response.status).toBe(status);
    }
  });
});

describe("Cloudflare inbox transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("cursor transport", () => {
    test("checks the cursor deadline again if a timer wakes early", async () => {
      let now = Date.now();
      const waitTil = now + 1000;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      vi.stubGlobal("setTimeout", (callback: () => void, delay: number) => {
        now += Math.max(1, delay - 1);
        callback();
      });
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      const cursor = JSON.stringify({ cursor: "start", waitTil });
      await new Inboxes().query(inboxUrl, { cursor }).next();
      expect(now).toBeGreaterThanOrEqual(waitTil);
    });

    test.each(["query", "export"] as const)("%s cursors use stable URLs and CBOR bodies", async (type) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([{ ...message, pinnedByMe: true }], "next"));
      vi.stubGlobal("fetch", fetch);
      const inboxes = new Inboxes();
      const query = (cursor: string) => type === "query"
        ? inboxes.query(inboxUrl, { cursor }, { token: "synthetic-token" })
        : inboxes.export(inboxUrl, "synthetic-token", cursor);
      const stream = query("cursor-1");
      expect(await stream.next()).toMatchObject({ done: false, value: { ...message, pinnedByMe: true } });
      expect(await stream.next()).toEqual({ done: true, value: { cursor: "next" } });
      await query("cursor-2").next();
      expect(fetch.mock.calls.map((call) => call[0])).toEqual([
        `${inboxUrl}/${type}`, `${inboxUrl}/${type}`,
      ]);
      for (const [i, [, init]] of fetch.mock.calls.entries()) {
        expect(init!.method).toBe("POST");
        expect(dagCborDecode(init!.body as Uint8Array))
          .toEqual({ cursor: `cursor-${i + 1}` });
        expect(new Headers(init!.headers).get("Authorization"))
          .toBe("Bearer synthetic-token");
      }
    });

    test.each(["query", "export"] as const)(
      "%s skips empty pages and yields the next message",
      async (kind) => {
        const fetch = vi.fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(queryPage([], "more", true))
          .mockResolvedValueOnce(queryPage([{ ...message, pinnedByMe: true }], "end"));
        vi.stubGlobal("fetch", fetch);
        const service = new Inboxes();
        const stream = kind === "query"
          ? service.query(inboxUrl, { cursor: "start" }, { token: "token" })
          : service.export(inboxUrl, "token", "start");
        expect(fetch).not.toHaveBeenCalled();
        expect(await stream.next()).toMatchObject({
          done: false, value: { ...message, pinnedByMe: true },
        });
        expect(await stream.next()).toEqual({ done: true, value: { cursor: "end" } });
        expect(fetch).toHaveBeenCalledTimes(2);
      },
    );

    test.each(["query", "export"] as const)("%s rejects a missing pin status", async (kind) => {
      const page = dagCborDecode<{ results: { p?: boolean }[] }>(
        await queryPage([message], "end").arrayBuffer(),
      );
      delete page.results[0].p;
      vi.stubGlobal("fetch", vi.fn(async () => cborResponse(page)));
      const inbox = new Inboxes();
      const stream = kind === "query"
        ? inbox.query(inboxUrl, { cursor: "start" }, { token: "token" })
        : inbox.export(inboxUrl, "token");
      await expect(stream.next()).rejects.toThrow();
    });

    test("URL queries encode the URL as the existing lookup key and pass the schema through", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      const url = "graffiti:example";
      const schema = { type: "object" } as const;
      await new Inboxes().query(inboxUrl, { url, schema }).next();
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe(`${inboxUrl}/query`);
      expect(new Headers(fetch.mock.calls[0][1]!.headers).has("Authorization")).toBe(false);
      expect(dagCborDecode(fetch.mock.calls[0][1]!.body as Uint8Array))
        .toEqual({ tags: [new TextEncoder().encode(url)], schema });
    });

    test("keeps filters on reader-visible fields off the wire and forwards value filters", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      const inbox = new Inboxes();
      const byChannel = { properties: { channels: { contains: { const: "quiet" } } } } as const;
      const byRecipient = { not: { required: ["allowed"] } } as const;
      const byValue = { allOf: [{ properties: { value: { required: ["channels"] } } }] } as const;
      for (const schema of [byChannel, byRecipient, byValue]) {
        await inbox.query(inboxUrl, { channels: ["quiet"], schema }).next();
      }
      const [channel, recipient, value] = fetch.mock.calls.map(([, init]) =>
        dagCborDecode<{ schema: JSONSchema }>(init!.body as Uint8Array).schema,
      );
      expect([channel, recipient]).toEqual([{}, {}]);
      const matches = await compileGraffitiObjectSchema(value);
      const object = { url: "graffiti:example", actor: "did:example:author", channels: [] };
      expect(matches({ ...object, value: { channels: [] } })).toBe(true);
      expect(matches({ ...object, value: {} })).toBe(false);
    });

    test("leaves constraints with different worker semantics to the client", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      const actor = { const: "did:example:author" };
      // Graffiti accepts a single matching tag. The worker would require two.
      const tags = { contains: { const: "foo" }, minContains: 2 };
      // The client ignores __proto__ in properties. The worker would test it.
      const fields = [{ properties: { tags } }, { properties: { ["__proto__"]: false } }] as const;
      for (const value of fields) {
        const schema = { properties: { actor, value } };
        await new Inboxes().query(inboxUrl, { channels: ["garden"], schema }).next();
      }
      for (const [, init] of fetch.mock.calls) {
        const body = init!.body as Uint8Array;
        expect(dagCborDecode<{ schema: unknown }>(body).schema).toEqual({ properties: { actor } });
      }
    });

    test("send and query use the deployed channel key without sending the name in shared indexes", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(cborResponse({ id: "sent" }))
        .mockResolvedValueOnce(queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      const inbox = new Inboxes();
      const object = { url: "graffiti:example", actor: "did:example:author", channels: [], value: {} };
      const payload = Uint8Array.of(255, 0, 128);
      const channelKey = new Uint8Array(Buffer.from("00921cc0ed0c62182710c7f0a6fa624ec7cbce64a2a3d73e8e9d2982bb7784cca9", "hex"));
      expect(await inbox.send(decentralizedSharedInbox, { ...object, channels: ["quiet"] }, payload)).toBe("sent");
      await inbox.query(decentralizedSharedInbox, { channels: ["quiet"], schema: {} }).next();
      const bodies = fetch.mock.calls.map(([, init]) => dagCborDecode(init!.body as Uint8Array));
      expect(bodies).toEqual([
        { m: { o: object, m: payload, t: [new TextEncoder().encode(object.url), channelKey] } },
        { tags: [channelKey], schema: {} },
      ]);
    });

    test("personal exports can omit the entire indexed object on the wire", async () => {
      const fetch = vi.fn(async () => cborResponse({
        results: [{
          id: "entry", p: true, m: { m: message.payload, t: [
            new TextEncoder().encode("graffiti:object"),
            new TextEncoder().encode("\x01identifier"),
          ] },
        }],
        hasMore: false,
        cursor: "end",
      }));
      vi.stubGlobal("fetch", fetch);
      expect(await Array.fromAsync(new Inboxes().export(inboxUrl, "token"))).toEqual([
        { messageId: "entry", pinnedByMe: true, payload: message.payload, channels: ["identifier"] },
      ]);
    });

    test("personal endpoints preserve masked identifiers in lookup keys without resolving the author", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => cborResponse({ id: "sent" }));
      vi.stubGlobal("fetch", fetch);
      const inbox = new Inboxes();
      const index = { url: "graffiti:example", actor: "did:example:author", channels: ["identifier"], value: {} };
      const endpoints = decentralizedTestUsers.map(user => user.inboxEndpoint);
      for (const endpoint of endpoints) {
        await inbox.send(endpoint, index, Uint8Array.of(1));
      }
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(endpoints.map(endpoint => endpoint + "/send"));
      for (const [, init] of fetch.mock.calls) {
        const { m } = dagCborDecode<{ m: { o: typeof index; t: Uint8Array[] } }>(init!.body as Uint8Array);
        expect(m.o.channels).toEqual([]);
        expect(m.t).toEqual([
          new TextEncoder().encode(index.url),
          new TextEncoder().encode("\x01identifier"),
        ]);
      }
    });

    test("initial exports use an empty CBOR object", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      await new Inboxes().export(inboxUrl, "token").next();
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe(`${inboxUrl}/export`);
      expect(dagCborDecode(fetch.mock.calls[0][1]!.body as Uint8Array)).toEqual({});
    });
  });

  describe("request deadlines", () => {
    test("a stalled request is aborted", async () => {
      const realTimeout = AbortSignal.timeout;
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(5));
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, options: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = options.signal as AbortSignal;
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        ),
      );

      await expect(new Inboxes().query(inboxUrl, { channels: [], schema: {} }).next()).rejects.toMatchObject({
        name: "TimeoutError",
      });
    });

    test("the deadline remains active while reading a response body", async () => {
      const realTimeout = AbortSignal.timeout;
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(5));
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, options: RequestInit) => {
          const signal = options.signal as AbortSignal;
          const body = new ReadableStream({
            start(controller) {
              signal.addEventListener("abort", () => controller.error(signal.reason), {
                once: true,
              });
            },
          });
          return Promise.resolve(new Response(body));
        }),
      );

      await expect(new Inboxes().query(inboxUrl, { channels: [], schema: {} }).next()).rejects.toMatchObject({
        name: "TimeoutError",
      });
    });
  });
});
