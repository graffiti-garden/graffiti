import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { InboxHistory } from "./inbox-history";
import { createMessageStore } from "./message-store";
import { Inboxes, PINNED_BY_ME_KEY, type InboxMessageBase } from "../../1-services/4-inboxes";
import { GraffitiErrorUnauthorized } from "../../1-services/utilities";
import { randomBytes } from "@noble/hashes/utils.js";
import { GraffitiErrorCursorExpired, type GraffitiObjectBase } from "@graffiti-garden/api";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";

export function inboxTests(inboxEndpoint: string, inboxToken: string) {
  describe("InboxHistory", async () => {
    const inboxes = new InboxHistory();
    const http = new Inboxes();

    test("send and query", async () => {
      const tags = [randomBytes(), randomBytes()];
      const metadata = randomBytes();
      const object: GraffitiObjectBase = {
        url: "url:example",
        actor: "did:example",
        channels: ["example", "something"],
        value: {
          nested: {
            property: [1, "askdfj", null],
          },
        },
        allowed: ["did:example2"],
      };

      const sending = {
        m: metadata,
        o: object,
        t: tags,
      };
      const messageId = await http.send(inboxEndpoint, sending);

      const iterator = inboxes.query<{}>(inboxEndpoint, tags, {}, inboxToken);

      const result = await iterator.next();
      assert(!result.done);

      expect(result.value.m.t).toEqual(tags);
      expect(result.value.m.o).toEqual(object);
      expect(result.value.id).toEqual(messageId);

      const endResult = await iterator.next();
      expect(endResult.done).toBe(true);
    });

    test("query with continue", async () => {
      const tags = [randomBytes(), randomBytes()];

      const nullResult = await inboxes
        .query<{}>(inboxEndpoint, tags, {}, inboxToken)
        .next();
      assert(nullResult.done);
      const cursor = nullResult.value;

      const metadata = randomBytes();

      const messageId = await http.send(inboxEndpoint, {
        o: {
          url: "url:example",
          actor: "did:example",
          channels: ["example", "something"],
          value: {
            nested: {
              property: [1, "askdfj", null],
            },
          },
          allowed: ["did:example2"],
        },
        t: [randomBytes(), tags[0]],
        m: metadata,
      });

      const result = await inboxes
        .continueQuery(inboxEndpoint, cursor, inboxToken)
        .next();
      assert(!result.done);
      expect(result.value.id).toEqual(messageId);
    });

    test("unauthorized access", async () => {
      const tags = [randomBytes()];

      await expect(
        inboxes.query(inboxEndpoint, tags, {}, "invalid-token").next(),
      ).rejects.toThrowError(GraffitiErrorUnauthorized);
      await expect(
        inboxes.export(inboxEndpoint, "invalid-token").next(),
      ).rejects.toThrowError(GraffitiErrorUnauthorized);
    }, 30000);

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

    test("query paged", async () => {
      const tags = [randomBytes(), randomBytes()];

      const numSends = 211;
      const sentIds = new Set<string>();
      for (let i = 0; i < numSends; i++) {
        sentIds.add(await http.send(inboxEndpoint, {
          t: tags,
          m: randomBytes(),
          o: {
            url: "url:example",
            actor: "did:example",
            channels: ["example", "something"],
            value: {
              nested: {
                property: [1, "askdfj", null],
              },
            },
            allowed: ["did:example2"],
          },
        }));
      }

      let cursor: string | undefined;
      for (const [page, expectedCount] of [10, 100, 101].entries()) {
        const response = await fetch(
          `${inboxEndpoint}/query`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/cbor",
              Authorization: `Bearer ${inboxToken}`,
            },
            body: dagCborEncode(cursor
              ? { cursor }
              : { tags: [tags[1]], schema: {} }).slice(),
          },
        );
        expect(response.status).toBe(200);
        const pageResult = dagCborDecode(new Uint8Array(await response.arrayBuffer())) as {
          results: unknown[];
          hasMore: boolean;
          cursor: string;
        };
        expect(pageResult.results).toHaveLength(expectedCount);
        expect(pageResult.hasMore).toBe(page < 2);
        cursor = pageResult.cursor;
      }

      const iterator = inboxes.query(
        inboxEndpoint,
        [randomBytes(), tags[1], randomBytes()],
        {},
        inboxToken,
      );

      const fetchOriginal = globalThis.fetch;
      const requests: { url: string; body: unknown }[] = [];
      globalThis.fetch = async (input, init) => {
        if (String(input).includes("/query")) requests.push({
          url: String(input),
          body: init?.body ? dagCborDecode(init.body as Uint8Array) : undefined,
        });
        return fetchOriginal(input, init);
      };
      let count = 0;
      try {
        for await (const _ of iterator) count++;
      } finally {
        globalThis.fetch = fetchOriginal;
      }
      expect(count).toBe(numSends);
      expect(new Set(requests.map((request) => request.url))).toEqual(
        new Set([`${inboxEndpoint}/query`]),
      );
      expect(requests.slice(1).every((request) =>
        !!request.body && typeof request.body === "object" && "cursor" in request.body,
      )).toBe(true);

      const exportRequests: { url: string; method?: string; body: unknown }[] = [];
      const exportedIds = new Set<string>();
      globalThis.fetch = async (input, init) => {
        if (String(input).includes("/export")) exportRequests.push({
          url: String(input), method: init?.method,
          body: dagCborDecode(init!.body as Uint8Array),
        });
        return fetchOriginal(input, init);
      };
      try {
        for await (const result of inboxes.export(inboxEndpoint, inboxToken)) {
          if (sentIds.has(result.id)) exportedIds.add(result.id);
        }
      } finally {
        globalThis.fetch = fetchOriginal;
      }
      expect(exportedIds).toEqual(sentIds);
      expect(exportRequests.length).toBeGreaterThan(1);
      expect(exportRequests.every((request) => request.url === `${inboxEndpoint}/export` && request.method === "POST")).toBe(true);
      expect(exportRequests[0].body).toEqual({});
      expect(exportRequests.slice(1).every((request) =>
        !!request.body && typeof request.body === "object" && "cursor" in request.body,
      )).toBe(true);
    }, 100000);
  });
}

// Focused client behavior tests use mocked network and browser locks.
const inboxUrl = "https://example.test/inbox";
const message = {
  id: "message-1",
  m: {
    t: [new Uint8Array([1])],
    o: {
      url: "https://example.test/object",
      actor: "did:example:author",
      channels: ["test"],
      value: {},
    },
    m: new Uint8Array([2]),
  },
};

function cborResponse(value: unknown) {
  return new Response(new Uint8Array(dagCborEncode(value)).slice(), {
    headers: { "Content-Type": "application/cbor" },
  });
}

function queryPage<T extends InboxMessageBase>(results: T[], cursor: string, hasMore = false) {
  return cborResponse({ results, hasMore, cursor });
}

class TestInboxHistory extends InboxHistory {
  constructor() {
    // Exercise query locking with a local store standing in for shared storage.
    super(undefined, async () => ({ ...await createMessageStore(), shared: true }));
  }

  async prepareCache() {
    await this.store;
  }

  async deleteCachedQuery(key: string) {
    await (await this.store).deleteQuery(key);
  }

}

function enableLockPath(request: unknown) {
  vi.stubGlobal("window", { navigator: { locks: { request } } });
}

export function inboxUnitTests() {
  describe("InboxHistory unit", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    test.each(["query", "export"] as const)("%s passes fresh pin hints through without caching them", async kind => {
      const first = { ...message, [PINNED_BY_ME_KEY]: true };
      const second = { ...message, id: "message-2", [PINNED_BY_ME_KEY]: false };
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(queryPage([first], "first", true))
        .mockResolvedValueOnce(queryPage([second], "second"))
        .mockResolvedValueOnce(queryPage([], "third"));
      vi.stubGlobal("fetch", fetch);
      const history = new InboxHistory();
      const stream = () => kind === "query"
        ? history.query(inboxUrl, message.m.t, {}, "token")
        : history.export(inboxUrl, "token");
      const fresh = [];
      for await (const item of stream()) fresh.push(item);
      expect(fresh).toEqual([first, second]);
      // A later replay retains both bodies, but neither account-specific hint.
      const replayed = [];
      for await (const item of stream()) replayed.push(item);
      expect(replayed).toEqual([message, { ...message, id: "message-2" }]);
      expect(fetch).toHaveBeenCalledTimes(3);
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

      test("initial queries encode their tags and schema", async () => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([], "next"));
        vi.stubGlobal("fetch", fetch);
        const tags = [new Uint8Array([1, 2])];
        const schema = { type: "object" } as const;
        await new Inboxes().query(inboxUrl, { tags, schema });
        expect(fetch).toHaveBeenCalledOnce();
        expect(fetch.mock.calls[0][0]).toBe(`${inboxUrl}/query`);
        expect(dagCborDecode(fetch.mock.calls[0][1]!.body as Uint8Array))
          .toEqual({ tags, schema });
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

    describe("inbox stream lock and network failures", () => {
      test.each(["request", "body", "CBOR", "shape"])("backs off after an initial %s failure without caching the failed page", async (stage) => {
        const failure = new Error("offline");
        const fetch = vi.fn<typeof globalThis.fetch>(async () => {
          if (stage === "body") {
            return new Response(new ReadableStream({
              start(controller) { controller.error(failure); },
            }));
          }
          if (stage === "CBOR") return new Response(new Uint8Array([0xff]));
          if (stage === "shape") return cborResponse({ results: null, hasMore: false, cursor: "invalid" });
          throw failure;
        });
        vi.stubGlobal("fetch", fetch);
        vi.spyOn(console, "error").mockImplementation(() => {});
        const realSetTimeout = globalThis.setTimeout;
        const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(
          ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
            realSetTimeout(
              handler,
              delay === 5000 ? 0 : delay,
              ...args,
            )) as typeof setTimeout,
        );

        const inboxes = new InboxHistory();
        const next = inboxes.query(inboxUrl, [], {}).next();
        await expect(next).rejects.toBeInstanceOf(Error);
        if (stage === "request" || stage === "body") await expect(next).rejects.toBe(failure);
        expect(fetch).toHaveBeenCalledOnce();
        expect(timer).toHaveBeenCalledWith(expect.any(Function), 5000);

        // A later poll can recover, starting from the same position rather
        // than a cursor from an unreadable or malformed response.
        fetch.mockImplementation(async () => queryPage([message], "recovered"));
        const recovered = inboxes.query(inboxUrl, [], {});
        expect((await recovered.next()).value).toEqual(message);
        expect((await recovered.next()).done).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(dagCborDecode(fetch.mock.calls[1][1]!.body as Uint8Array))
          .toEqual({ tags: [], schema: {} });
      });

      test("a rejected lock request rejects the stream", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        const error = new Error("lock request failed");
        enableLockPath(vi.fn(() => Promise.reject(error)));

        await expect(
          inboxes.query("https://example.test/inbox", [], {}).next(),
        ).rejects.toBe(error);
      });

      test("waiting for another tab's lock has a deadline", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        const timeoutError = new DOMException("timed out", "TimeoutError");
        vi.spyOn(AbortSignal, "timeout").mockReturnValue(
          AbortSignal.abort(timeoutError),
        );
        const request = vi.fn(
          (
            _key: string,
            _options: { signal?: AbortSignal },
          ) => Promise.reject(timeoutError),
        );
        enableLockPath(request);

        await expect(
          inboxes.query("https://example.test/inbox", [], {}).next(),
        ).rejects.toThrow("Timed out waiting for another tab's inbox query");
        expect(request).toHaveBeenCalledOnce();
      });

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

        await expect(new Inboxes().query(inboxUrl, { tags: [], schema: {} })).rejects.toMatchObject({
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

        await expect(new Inboxes().query(inboxUrl, { tags: [], schema: {} })).rejects.toMatchObject({
          name: "TimeoutError",
        });
      });
    });

    describe("inbox query cache", () => {
      test.each(["query", "export"] as const)("%s discards cached history when the server expires its cursor", async kind => {
        const fetch = vi.fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(queryPage([message], "before-cleanup"))
          .mockResolvedValueOnce(new Response("Cursor expired", { status: 410 }))
          .mockResolvedValueOnce(queryPage([], "after-cleanup"));
        vi.stubGlobal("fetch", fetch);
        const history = new InboxHistory();
        const read = async () => {
          const messages = [];
          const stream = kind === "query"
            ? history.query(inboxUrl, message.m.t, {}, "token")
            : history.export(inboxUrl, "token");
          for await (const item of stream) messages.push(item);
          return messages;
        };
        expect(await read()).toEqual([message]);
        // The old message remains in the body cache, but must no longer replay.
        expect(await read()).toEqual([]);
        expect(fetch).toHaveBeenCalledTimes(3);
      });

      test("reuses completed queries, including empty results, unless refreshed", async () => {
        const fetch = vi.fn(async () => queryPage([message], "cursor"));
        vi.stubGlobal("fetch", fetch);
        const inboxes = new InboxHistory();
        const read = { refresh: false };
        async function collect(options = read, token = "owner", tags: Uint8Array[] = []) {
          const results = [];
          for await (const result of inboxes.query(inboxUrl, tags, {}, token, options)) results.push(result);
          return results;
        }
        expect(await collect()).toEqual([message]);
        expect(await collect()).toEqual([message]);
        expect(fetch).toHaveBeenCalledTimes(1);
        await collect({ ...read, refresh: true });
        expect(fetch).toHaveBeenCalledTimes(2);
        await collect(read, "different-token");
        expect(fetch).toHaveBeenCalledTimes(3);

        fetch.mockImplementation(async () => queryPage([], "empty"));
        const missing = [new Uint8Array([99])];
        expect(await collect(read, "owner", missing)).toEqual([]);
        expect(await collect(read, "owner", missing)).toEqual([]);
        expect(fetch).toHaveBeenCalledTimes(4);
      });

      test("fetches the next page while the current message is yielded", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        let held = 0;
        enableLockPath(vi.fn(async (
          key: string,
          _options: { signal?: AbortSignal },
          callback: (lock: Lock) => Promise<unknown>,
        ) => {
          held++;
          try {
            return await callback({ name: key, mode: "exclusive" });
          } finally {
            held--;
          }
        }));
        let prefetchAborted = false;
        const fetch = vi.fn((_url: string, options: RequestInit) => {
          if (fetch.mock.calls.length === 1) {
            return Promise.resolve(queryPage([message], "cursor-1", true));
          }
          return new Promise<Response>((_resolve, reject) => {
            const signal = options.signal as AbortSignal;
            signal.addEventListener("abort", () => {
              prefetchAborted = true;
              reject(signal.reason);
            }, { once: true });
          });
        });
        vi.stubGlobal("fetch", fetch);

        const iterator = inboxes.query(inboxUrl, [new Uint8Array([1])], {});
        expect((await iterator.next()).value).toEqual(message);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
        expect(fetch.mock.calls[1][0]).toBe(`${inboxUrl}/query`);
        expect(dagCborDecode(fetch.mock.calls[1][1]!.body as Uint8Array))
          .toEqual({ cursor: "cursor-1" });
        await iterator.return("");
        expect(prefetchAborted).toBe(true);
        await vi.waitFor(() => expect(held).toBe(0));
      });

      test("reports a cursor that expires after the first page", async () => {
        const fetch = vi.fn()
          .mockResolvedValueOnce(queryPage([message], "cursor-1", true))
          .mockResolvedValueOnce(new Response("stale", { status: 410 }));
        vi.stubGlobal("fetch", fetch);

        const iterator = new InboxHistory().query(inboxUrl, [new Uint8Array([1])], {});
        expect((await iterator.next()).value).toEqual(message);
        await expect(iterator.next()).rejects.toBeInstanceOf(
          GraffitiErrorCursorExpired,
        );
        expect(fetch).toHaveBeenCalledTimes(2);
      });

      test("does not replay messages after another tab resets the cache", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        let markPrefetchStarted!: () => void;
        const prefetchStarted = new Promise<void>((resolve) => {
          markPrefetchStarted = resolve;
        });
        let releasePrefetch!: () => void;
        const pause = new Promise<void>((resolve) => {
          releasePrefetch = resolve;
        });
        let lockCalls = 0;
        let cacheKey = "";
        enableLockPath(vi.fn(async (
          name: string,
          _options: { signal?: AbortSignal },
          work: (lock: Lock) => Promise<unknown>,
        ) => {
          cacheKey = name.slice("graffiti:inbox:".length);
          if (++lockCalls === 2) {
            markPrefetchStarted();
            await pause;
          }
          return work({ name, mode: "exclusive" });
        }));
        vi.stubGlobal("fetch", vi.fn(async () => queryPage([message], "cursor-1", true)));

        const iterator = inboxes.query(inboxUrl, [new Uint8Array([1])], {});
        expect((await iterator.next()).value).toEqual(message);
        await prefetchStarted;
        await inboxes.deleteCachedQuery(cacheKey);
        releasePrefetch();
        await expect(iterator.next()).rejects.toBeInstanceOf(
          GraffitiErrorCursorExpired,
        );
      });

      test("a later query reads messages from the cached server cursor", async () => {
        const fetch = vi.fn()
          .mockResolvedValueOnce(queryPage([message], "cursor-1"))
          .mockResolvedValueOnce(queryPage([], "cursor-2"));
        vi.stubGlobal("fetch", fetch);
        const inboxes = new InboxHistory();
        const tags = [new Uint8Array([1])];

        const first = inboxes.query(inboxUrl, tags, {});
        expect((await first.next()).value).toEqual(message);
        expect((await first.next()).done).toBe(true);

        const second = inboxes.query(inboxUrl, tags, {});
        expect((await second.next()).value).toEqual(message);
        expect((await second.next()).done).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls[1][0]).toBe(`${inboxUrl}/query`);
        expect(dagCborDecode(fetch.mock.calls[1][1]!.body as Uint8Array))
          .toEqual({ cursor: "cursor-1" });
      });

      test("does not hold the query lock while a message is yielded", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        let held = false;
        enableLockPath(vi.fn(async (
          key: string,
          _options: { ifAvailable?: boolean },
          callback: (lock: Lock) => Promise<unknown>,
        ) => {
          held = true;
          try {
            return await callback({ name: key, mode: "exclusive" });
          } finally {
            held = false;
          }
        }));
        vi.stubGlobal("fetch", vi.fn(async () => queryPage([message], "cursor-1")));

        const iterator = inboxes.query(inboxUrl, [new Uint8Array([1])], {});
        try {
          expect((await iterator.next()).value).toEqual(message);
          expect(held).toBe(false);
        } finally {
          await iterator.return("");
        }
      });

      test("closing a yielded query leaves no lock held", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        let held = false;
        enableLockPath(vi.fn(async (
          key: string,
          _options: { ifAvailable?: boolean },
          callback: (lock: Lock) => Promise<unknown>,
        ) => {
          held = true;
          try {
            return await callback({ name: key, mode: "exclusive" });
          } finally {
            held = false;
          }
        }));
        vi.stubGlobal("fetch", vi.fn(async () => queryPage([message], "cursor-1")));

        const iterator = inboxes.query(inboxUrl, [new Uint8Array([1])], {});
        expect((await iterator.next()).value).toEqual(message);
        expect(held).toBe(false);
        await iterator.return("");
        expect(held).toBe(false);
      });

      test("concurrent queries reuse a page fetched under the lock", async () => {
        const inboxes = new TestInboxHistory();
        await inboxes.prepareCache();
        let releasePrevious = Promise.resolve();
        let requests = 0;
        let bothRequested!: () => void;
        const ready = new Promise<void>((resolve) => { bothRequested = resolve; });
        enableLockPath(vi.fn(async (
          key: string,
          _options: { signal?: AbortSignal },
          callback: (lock: Lock) => Promise<unknown>,
        ) => {
          requests++;
          if (requests === 2) bothRequested();
          const previous = releasePrevious;
          let release!: () => void;
          releasePrevious = new Promise<void>((resolve) => { release = resolve; });
          await previous;
          try {
            return await callback({ name: key, mode: "exclusive" });
          } finally {
            release();
          }
        }));
        const nextMessage = { ...message, id: "message-2" };
        const fetch = vi.fn(async () => {
          await ready;
          return fetch.mock.calls.length === 1
            ? queryPage([message], "cursor-1", true)
            : queryPage([nextMessage], "cursor-2");
        });
        vi.stubGlobal("fetch", fetch);

        const tags = [new Uint8Array([1])];
        const first = inboxes.query(inboxUrl, tags, {});
        const second = inboxes.query(inboxUrl, tags, {});
        const firstPending = first.next();
        const secondPending = second.next();
        const firstResult = await firstPending;
        const secondResult = await secondPending;
        expect(firstResult.value).toEqual(message);
        expect(secondResult.value).toEqual(message);
        const firstNextPending = first.next();
        const secondNextPending = second.next();
        const firstNext = await firstNextPending;
        const secondNext = await secondNextPending;
        expect(firstNext.value).toEqual(nextMessage);
        expect(secondNext.value).toEqual(nextMessage);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect((await first.next()).done).toBe(true);
        expect((await second.next()).done).toBe(true);
      });

    });
  });
}
