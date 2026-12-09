import { decentralizedTestUsers, useCloudflareTestEnvironment } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { inboxUrl, message, cborResponse, queryPage } from "../../../1-services/src/inboxes/custom-cloudflare/tests/inbox-page.js";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { InboxHistory } from "../../src/discovery/inbox-history.js";
import { createMessageStore } from "../../src/discovery/message-store.js";
import { Inboxes } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import { GraffitiErrorUnauthorized } from "../../../1-services/index.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { GraffitiErrorCursorExpired, type GraffitiObjectBase } from "@graffiti-garden/api";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";

describe("InboxHistory", async () => {
  useCloudflareTestEnvironment();
  const { inboxEndpoint, token: inboxToken } = decentralizedTestUsers[0];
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
      payload: metadata,
      object,
      tags,
    };
    const messageId = await http.send(inboxEndpoint, sending);

    const iterator = inboxes.query<{}>(inboxEndpoint, tags, {}, { role: "personal", token: inboxToken });

    const result = await iterator.next();
    assert(!result.done);

    expect(result.value.body.tags).toEqual(tags);
    expect(result.value.body.object).toEqual(object);
    expect(result.value.messageId).toEqual(messageId);

    const endResult = await iterator.next();
    expect(endResult.done).toBe(true);
  });

  test("query with continue", async () => {
    const tags = [randomBytes(), randomBytes()];

    const nullResult = await inboxes
      .query<{}>(inboxEndpoint, tags, {}, { role: "personal", token: inboxToken })
      .next();
    assert(nullResult.done);
    const cursor = nullResult.value;

    const metadata = randomBytes();

    const messageId = await http.send(inboxEndpoint, {
      object: {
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
      tags: [randomBytes(), tags[0]],
      payload: metadata,
    });

    const result = await inboxes
      .continueQuery(inboxEndpoint, cursor, { role: "personal", token: inboxToken })
      .next();
    assert(!result.done);
    expect(result.value.messageId).toEqual(messageId);
  });

  test("unauthorized access", async () => {
    const tags = [randomBytes()];

    await expect(
      inboxes.query(inboxEndpoint, tags, {}, { role: "personal", token: "invalid-token" }).next(),
    ).rejects.toThrowError(GraffitiErrorUnauthorized);
    await expect(
      inboxes.export(inboxEndpoint, "invalid-token").next(),
    ).rejects.toThrowError(GraffitiErrorUnauthorized);
  }, 30000);

  test("query paged", async () => {
    const tags = [randomBytes(), randomBytes()];

    const numSends = 211;
    const sentIds = new Set<string>();
    for (let i = 0; i < numSends; i++) {
      sentIds.add(await http.send(inboxEndpoint, {
        tags,
        payload: randomBytes(),
        object: {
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
      { role: "personal", token: inboxToken },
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
        if (sentIds.has(result.messageId)) exportedIds.add(result.messageId);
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

// Focused client behavior tests use mocked network and browser locks.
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

describe("InboxHistory unit", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("rejects a cached object that no longer matches the query schema", async () => {
    const store = await createMessageStore();
    const history = new InboxHistory(undefined, async () => store);
    const fetch = vi.fn(async () => queryPage([message], "next"));
    vi.stubGlobal("fetch", fetch);
    const schema = { properties: { actor: { const: message.body.object.actor } } } as const;
    const read = () => history.query(inboxUrl, message.body.tags, schema, undefined, { refresh: false });
    const first = read();
    expect((await first.next()).value).toEqual(message);
    await first.return("");

    const object = { ...message.body.object, actor: "did:example:other" };
    vi.spyOn(store, "getMessages").mockResolvedValueOnce([{ ...message, body: { ...message.body, object } }]);
    await expect(read().next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test.each(["query", "export"] as const)("%s passes fresh pin hints through without caching them", async kind => {
    const first = { ...message, pinnedByMe: true };
    const second = { ...message, messageId: "message-2", pinnedByMe: false };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(queryPage([first], "first", true))
      .mockResolvedValueOnce(queryPage([second], "second"))
      .mockResolvedValueOnce(queryPage([], "third"));
    vi.stubGlobal("fetch", fetch);
    const history = new InboxHistory();
    const stream = () => kind === "query"
      ? history.query(inboxUrl, message.body.tags, {}, { role: "shared", token: "token" })
      : history.export(inboxUrl, "token");
    const fresh = [];
    for await (const item of stream()) fresh.push(item);
    expect(fresh).toEqual([first, second]);
    // A later replay retains both bodies, but neither account-specific hint.
    const replayed = [];
    for await (const item of stream()) replayed.push(item);
    expect(replayed).toEqual([message, { ...message, messageId: "message-2" }]);
    expect(fetch).toHaveBeenCalledTimes(3);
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
          ? history.query(inboxUrl, message.body.tags, {}, { role: "shared", token: "token" })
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
        for await (const result of inboxes.query(inboxUrl, tags, {}, { role: "shared", token }, options)) results.push(result);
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
      const nextMessage = { ...message, messageId: "message-2" };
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
