import { useCloudflareTestEnvironment, decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { randomBytes } from "@noble/hashes/utils.js";
import { Inboxes } from "../index.js";
import { cborResponse, inboxUrl, message, queryPage } from "./inbox-page.js";

describe("Personal inbox HTTP API", () => {
  useCloudflareTestEnvironment();
  const { inboxEndpoint, token: inboxToken } = decentralizedTestUsers[0];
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
    const beforeMigration = Buffer.from(dagCborEncode({ ...decoded, version: 1, waitTil: 0 })).toString("base64url");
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
    expect(version).toBe(2);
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
    const encodeCursor = (createdAt: number, waitTil: number, version: number | null = 2) =>
      Buffer.from(dagCborEncode({ ...(version === null ? {} : { version }), sinceSeq: 0, createdAt, waitTil })).toString("base64url");
    for (const [body, status] of [
      [{ cursor: "invalid-cursor" }, 410],
      [{ cursor: encodeCursor(Date.now(), 0, null) }, 410],
      [{ cursor: encodeCursor(Date.now(), 0, 1) }, 410],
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
    test.each(["query", "export"] as const)("%s cursors use stable URLs and CBOR bodies", async (type) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([message], "next"));
      vi.stubGlobal("fetch", fetch);
      const inboxes = new Inboxes();
      const query = (cursor: string) => type === "query"
        ? inboxes.query(inboxUrl, { cursor }, "synthetic-token")
        : inboxes.export(inboxUrl, "synthetic-token", cursor);
      // The HTTP service supplies decoded pages; callers never read Response bodies.
      expect(await query("cursor-1"))
        .toEqual({ results: [message], hasMore: false, cursor: "next", waitTil: undefined });
      await query("cursor-2");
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

    test("URL queries encode the URL as the existing lookup key and pass the schema through", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      const url = "graffiti:example";
      const schema = { type: "object" } as const;
      await new Inboxes().query(inboxUrl, { url, schema });
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe(`${inboxUrl}/query`);
      expect(dagCborDecode(fetch.mock.calls[0][1]!.body as Uint8Array))
        .toEqual({ tags: [new TextEncoder().encode(url)], schema });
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
      expect(await inbox.send(inboxUrl, { ...object, channels: ["quiet"] }, payload)).toBe("sent");
      await inbox.query(inboxUrl, { channels: ["quiet"], schema: {} });
      const bodies = fetch.mock.calls.map(([, init]) => dagCborDecode(init!.body as Uint8Array));
      expect(bodies).toEqual([
        { m: { o: object, m: payload, t: [new TextEncoder().encode(object.url), channelKey] } },
        { tags: [channelKey], schema: {} },
      ]);
    });

    test("only the author's personal inbox receives channel names in its schema index", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => cborResponse({ id: "sent" }));
      vi.stubGlobal("fetch", fetch);
      const actor = "did:example:author";
      const resolve = vi.fn(async () => ({ id: actor, service: [{
        id: "#graffitiPersonalInbox", type: "GraffitiInbox", serviceEndpoint: inboxUrl,
      }] }));
      const inbox = new Inboxes({ resolve });
      const index = { url: "graffiti:example", actor, channels: ["quiet"], value: {} };
      await inbox.send(inboxUrl, index, Uint8Array.of(1));
      await inbox.send("https://example.test/recipient", index, Uint8Array.of(2));
      resolve.mockRejectedValueOnce(new Error("Offline"));
      await inbox.send(inboxUrl, index, Uint8Array.of(3));
      const bodies = fetch.mock.calls.map(([, init]) =>
        dagCborDecode<{ m: { o: typeof index } }>(init!.body as Uint8Array));
      expect(bodies.map(({ m }) => m.o.channels)).toEqual([["quiet"], [], []]);
    });

    test("initial exports use an empty CBOR object", async () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
      vi.stubGlobal("fetch", fetch);
      await new Inboxes().export(inboxUrl, "token");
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

      await expect(new Inboxes().query(inboxUrl, { channels: [], schema: {} })).rejects.toMatchObject({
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

      await expect(new Inboxes().query(inboxUrl, { channels: [], schema: {} })).rejects.toMatchObject({
        name: "TimeoutError",
      });
    });
  });
});
