import { Inboxes } from "../../custom-cloudflare/index.js";
import { Inboxes as InboxesWithHistory } from "../../index.js";
import { personalInboxTests, sharedInboxTests } from "../../../../tests/index.js";
import {
  decentralizedSharedInbox,
  decentralizedTestUsers,
  useCloudflareTestEnvironment,
} from "../../../common/custom-cloudflare/tests/environment.js";
import {
  inboxUrl,
  message,
  cborResponse,
  queryPage,
} from "../../custom-cloudflare/tests/inbox-page.js";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { InboxHistory } from "../index.js";
import { createMessageStore } from "../message-store.js";
import { mockCacheStorage } from "../../../../../0-shared/tests/mock-cache-storage.js";
import { GraffitiErrorUnauthorized } from "../../../../index.js";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  GraffitiErrorCursorExpired,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";
import { decode as dagCborDecode } from "@ipld/dag-cbor";

describe("InboxHistory", async () => {
  useCloudflareTestEnvironment();
  const { inboxEndpoint, token: inboxToken } = decentralizedTestUsers[0];
  const createInboxes = () => new InboxesWithHistory(new Inboxes());
  personalInboxTests(createInboxes, inboxEndpoint, inboxToken);
  sharedInboxTests(
    createInboxes,
    decentralizedSharedInbox,
    inboxToken,
    decentralizedTestUsers[1].token,
  );

  const inboxes = new InboxHistory(new Inboxes());
  const http = new Inboxes();
  const send = (
    endpoint: string,
    { object, payload }: { object: GraffitiObjectBase; payload: Uint8Array },
  ) => http.send(endpoint, object, payload);

  test("send and query", async () => {
    const channels = [crypto.randomUUID(), crypto.randomUUID()];
    const metadata = randomBytes();
    const object: GraffitiObjectBase = {
      url: "url:example",
      actor: "did:example",
      channels,
      value: {
        nested: {
          property: [1, "askdfj", null],
        },
      },
      allowed: ["did:example2"],
    };

    const messageId = await http.send(inboxEndpoint, object, metadata);

    const iterator = inboxes.query(
      inboxEndpoint,
      { channels, schema: {} },
      { token: inboxToken },
    );

    const result = await iterator.next();
    assert(!result.done);

    expect(result.value.payload).toEqual(metadata);
    expect(result.value.messageId).toEqual(messageId);

    const endResult = await iterator.next();
    expect(endResult.done).toBe(true);
  });

  test("query with continue", async () => {
    const channels = [crypto.randomUUID(), crypto.randomUUID()];

    const nullResult = await inboxes
      .query(inboxEndpoint, { channels, schema: {} }, { token: inboxToken })
      .next();
    assert(nullResult.done);
    const { cursor } = nullResult.value;

    const metadata = randomBytes();

    const messageId = await send(inboxEndpoint, {
      object: {
        url: "url:example",
        actor: "did:example",
        channels: [crypto.randomUUID(), channels[0]],
        value: {
          nested: {
            property: [1, "askdfj", null],
          },
        },
        allowed: ["did:example2"],
      },
      payload: metadata,
    });

    const result = await inboxes
      .query(inboxEndpoint, { cursor }, { token: inboxToken })
      .next();
    assert(!result.done);
    expect(result.value.messageId).toEqual(messageId);
  });

  test("unauthorized access", async () => {
    const channels = [crypto.randomUUID()];

    await expect(
      inboxes
        .query(inboxEndpoint, { channels, schema: {} }, { token: "invalid-token" })
        .next(),
    ).rejects.toThrowError(GraffitiErrorUnauthorized);
    await expect(
      http.export(inboxEndpoint, "invalid-token").next(),
    ).rejects.toThrowError(GraffitiErrorUnauthorized);
  }, 30000);

  test("query paged", async () => {
    const channels = [crypto.randomUUID(), crypto.randomUUID()];

    const numSends = 211;
    const sentIds = new Set<string>();
    for (let i = 0; i < numSends; i++) {
      sentIds.add(
        await send(inboxEndpoint, {
          payload: randomBytes(),
          object: {
            url: "url:example",
            actor: "did:example",
            channels,
            value: {
              nested: {
                property: [1, "askdfj", null],
              },
            },
            allowed: ["did:example2"],
          },
        }),
      );
    }

    const iterator = inboxes.query(
      inboxEndpoint,
      {
        channels: [crypto.randomUUID(), channels[1], crypto.randomUUID()],
        schema: {},
      },
      { token: inboxToken },
    );

    const fetchOriginal = globalThis.fetch;
    const requests: { url: string; body: unknown }[] = [];
    const sizes: number[] = [];
    globalThis.fetch = async (input, init) => {
      const response = await fetchOriginal(input, init);
      if (String(input).includes("/query")) {
        const { results } = dagCborDecode<{ results: unknown[] }>(
          await response.clone().arrayBuffer(),
        );
        sizes.push(results.length);
        requests.push({
          url: String(input),
          body: init?.body ? dagCborDecode(init.body as Uint8Array) : undefined,
        });
      }
      return response;
    };
    let count = 0;
    try {
      for await (const _ of iterator) count++;
    } finally {
      globalThis.fetch = fetchOriginal;
    }
    expect(count).toBe(numSends);
    expect(sizes).toEqual([10, 100, 101]);
    expect(new Set(requests.map((request) => request.url))).toEqual(
      new Set([`${inboxEndpoint}/query`]),
    );
    expect(
      requests
        .slice(1)
        .every(
          (request) =>
            !!request.body &&
            typeof request.body === "object" &&
            "cursor" in request.body,
        ),
    ).toBe(true);

    const exportRequests: { url: string; method?: string; body: unknown }[] = [];
    const exportedIds = new Set<string>();
    globalThis.fetch = async (input, init) => {
      if (String(input).includes("/export"))
        exportRequests.push({
          url: String(input),
          method: init?.method,
          body: dagCborDecode(init!.body as Uint8Array),
        });
      return fetchOriginal(input, init);
    };
    try {
      for await (const result of http.export(inboxEndpoint, inboxToken)) {
        if (sentIds.has(result.messageId)) exportedIds.add(result.messageId);
      }
    } finally {
      globalThis.fetch = fetchOriginal;
    }
    expect(exportedIds).toEqual(sentIds);
    expect(exportRequests.length).toBeGreaterThan(1);
    expect(
      exportRequests.every(
        (request) =>
          request.url === `${inboxEndpoint}/export` && request.method === "POST",
      ),
    ).toBe(true);
    expect(exportRequests[0].body).toEqual({});
    expect(
      exportRequests
        .slice(1)
        .every(
          (request) =>
            !!request.body &&
            typeof request.body === "object" &&
            "cursor" in request.body,
        ),
    ).toBe(true);
  }, 100000);
});

// Focused client behavior tests use mocked network and browser locks.
class TestInboxHistory extends InboxHistory {
  constructor() {
    // Exercise query locking with a local store standing in for shared storage.
    super(new Inboxes(), 1, async () => ({
      ...(await createMessageStore()),
      shared: true,
    }));
  }

  async prepareCache() {
    await this.store;
  }

  async deleteCachedQuery(key: string) {
    await (await this.store).deleteQuery(key);
  }
}

function enableLockPath(request: unknown) {
  vi.stubGlobal("navigator", { locks: { request } });
}

describe("InboxHistory unit", () => {
  const body = { messageId: message.messageId, payload: message.payload };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("anonymous reads reuse empty-token history and stay separate from signed-in reads", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      queryPage([message], "cursor"),
    );
    vi.stubGlobal("fetch", fetch);
    const history = new InboxHistory(new Inboxes());
    const filter = { channels: ["public"], schema: {} };
    await Array.fromAsync(history.query(inboxUrl, filter, { token: "" }));
    const cached = await Array.fromAsync(
      history.query(inboxUrl, filter, { refresh: false }),
    );
    expect(cached).toEqual([body]);
    expect(fetch).toHaveBeenCalledOnce();

    await Array.fromAsync(history.query(inboxUrl, filter));
    const resumed = fetch.mock.calls[1][1]!;
    expect(new Headers(resumed.headers).has("Authorization")).toBe(false);
    expect(dagCborDecode(resumed.body as Uint8Array)).toEqual({ cursor: "cursor" });

    await Array.fromAsync(
      history.query(inboxUrl, filter, { token: "owner", refresh: false }),
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(new Headers(fetch.mock.calls[2][1]!.headers).get("Authorization")).toBe(
      "Bearer owner",
    );
  });

  test("query passes fresh pin hints through without caching them", async () => {
    const first = { ...message, pinnedByMe: true };
    const second = { ...message, messageId: "message-2", pinnedByMe: false };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(queryPage([first], "first", true))
      .mockResolvedValueOnce(queryPage([second], "second"))
      .mockResolvedValueOnce(queryPage([], "third"));
    vi.stubGlobal("fetch", fetch);
    const history = new InboxHistory(new Inboxes());
    const stream = () =>
      history.query(inboxUrl, { channels: ["test"], schema: {} }, { token: "token" });
    const fresh = [];
    for await (const item of stream()) fresh.push(item);
    expect(fresh).toEqual([first, second]);
    // A later replay retains both bodies, but neither account-specific hint.
    const replayed = [];
    for await (const item of stream()) replayed.push(item);
    expect(replayed).toEqual([body, { ...body, messageId: "message-2" }]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("a slower reader sees the pin hint for each arrival of the same ID", async () => {
    const first = { ...message, pinnedByMe: true };
    const second = { ...message, pinnedByMe: false };
    const fetch = vi.fn(async () => queryPage([first, second], "end"));
    vi.stubGlobal("fetch", fetch);
    const history = new InboxHistory(new Inboxes(), 1);
    const read = () =>
      history.query(inboxUrl, { channels: [], schema: {} }, { token: "owner" });

    const fast = read();
    expect((await fast.next()).value).toEqual(first);
    expect((await fast.next()).value).toEqual(second);
    const slow = read();
    expect((await slow.next()).value).toEqual(first);
    const end = await fast.next();
    expect(end.done).toBe(true);
    expect((await slow.next()).value).toEqual(second);
    expect(await slow.next()).toEqual(end);
    expect(fetch).toHaveBeenCalledOnce();
  });

  describe("inbox stream lock and network failures", () => {
    test.each(["request", "body", "CBOR", "shape"])(
      "backs off after an initial %s failure without caching the failed page",
      async (stage) => {
        const failure = new Error("offline");
        const fetch = vi.fn<typeof globalThis.fetch>(async () => {
          if (stage === "body") {
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(failure);
                },
              }),
            );
          }
          if (stage === "CBOR") return new Response(new Uint8Array([0xff]));
          if (stage === "shape")
            return cborResponse({
              results: null,
              hasMore: false,
              cursor: "invalid",
            });
          throw failure;
        });
        vi.stubGlobal("fetch", fetch);
        vi.spyOn(console, "error").mockImplementation(() => {});
        const realSetTimeout = globalThis.setTimeout;
        const timer = vi
          .spyOn(globalThis, "setTimeout")
          .mockImplementation(((
            handler: TimerHandler,
            delay?: number,
            ...args: unknown[]
          ) =>
            realSetTimeout(
              handler,
              delay === 5000 ? 0 : delay,
              ...args,
            )) as typeof setTimeout);

        const inboxes = new InboxHistory(new Inboxes());
        const next = inboxes.query(inboxUrl, { channels: [], schema: {} }).next();
        await expect(next).rejects.toBeInstanceOf(Error);
        if (stage === "request" || stage === "body")
          await expect(next).rejects.toBe(failure);
        expect(fetch).toHaveBeenCalledOnce();
        expect(timer).toHaveBeenCalledWith(expect.any(Function), 5000);

        // A later poll can recover, starting from the same position rather
        // than a cursor from an unreadable or malformed response.
        fetch.mockImplementation(async () => queryPage([message], "recovered"));
        const recovered = inboxes.query(inboxUrl, { channels: [], schema: {} });
        expect((await recovered.next()).value).toEqual(message);
        expect((await recovered.next()).done).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(
          dagCborDecode(fetch.mock.calls[1][1]!.body as Uint8Array),
        ).not.toHaveProperty("cursor");
      },
    );

    test("releases the query lock before backing off a failed request", async () => {
      const failure = new Error("Offline");
      const history = new TestInboxHistory();
      await history.prepareCache();
      let held = false;
      enableLockPath(
        async (_name: string, _options: unknown, work: () => Promise<unknown>) => {
          held = true;
          try {
            return await work();
          } finally {
            held = false;
          }
        },
      );
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(failure));
      const setTimer = globalThis.setTimeout;
      let heldDuringBackoff: boolean | undefined;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        handler: TimerHandler,
        delay?: number,
        ...args: unknown[]
      ) => {
        if (delay === 5000) heldDuringBackoff = held;
        return setTimer(handler, delay === 5000 ? 0 : delay, ...args);
      }) as typeof setTimeout);
      await expect(
        history.query(inboxUrl, { channels: ["x"], schema: {} }).next(),
      ).rejects.toBe(failure);
      expect(heldDuringBackoff).toBe(false);
    });

    test("a rejected lock request rejects the stream", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      const error = new Error("lock request failed");
      enableLockPath(vi.fn(() => Promise.reject(error)));

      await expect(
        inboxes
          .query("https://example.test/inbox", { channels: [], schema: {} })
          .next(),
      ).rejects.toBe(error);
    });

    test("waiting for another tab's lock has a deadline", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      const timeoutError = new DOMException("timed out", "TimeoutError");
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(timeoutError));
      const request = vi.fn((_key: string, _options: { signal?: AbortSignal }) =>
        Promise.reject(timeoutError),
      );
      enableLockPath(request);

      await expect(
        inboxes
          .query("https://example.test/inbox", { channels: [], schema: {} })
          .next(),
      ).rejects.toThrow("Timed out waiting for another tab's inbox query");
      expect(request).toHaveBeenCalledOnce();
    });
  });

  describe("inbox query cache", () => {
    test("query discards cached history when the server expires its cursor", async () => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(queryPage([message], "before-cleanup"))
        .mockResolvedValueOnce(new Response("Cursor expired", { status: 410 }))
        .mockResolvedValueOnce(queryPage([], "after-cleanup"));
      vi.stubGlobal("fetch", fetch);
      const history = new InboxHistory(new Inboxes());
      const read = async () => {
        const messages = [];
        const stream = history.query(
          inboxUrl,
          { channels: ["test"], schema: {} },
          { token: "token" },
        );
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
      const inboxes = new InboxHistory(new Inboxes());
      const read = { refresh: false };
      async function collect(options = read, token = "owner", channels: string[] = []) {
        const results = [];
        for await (const result of inboxes.query(
          inboxUrl,
          { channels, schema: {} },
          { token, ...options },
        ))
          results.push(result);
        return results;
      }
      expect(await collect()).toEqual([message]);
      expect(await collect()).toEqual([body]);
      expect(fetch).toHaveBeenCalledTimes(1);
      await collect({ ...read, refresh: true });
      expect(fetch).toHaveBeenCalledTimes(2);
      await collect(read, "different-token");
      expect(fetch).toHaveBeenCalledTimes(3);

      fetch.mockImplementation(async () => queryPage([], "empty"));
      const missing = ["missing"];
      expect(await collect(read, "owner", missing)).toEqual([]);
      expect(await collect(read, "owner", missing)).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    test("fetches the next page while the current message is yielded", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      let held = 0;
      enableLockPath(
        vi.fn(
          async (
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
          },
        ),
      );
      let prefetchAborted = false;
      const fetch = vi.fn((_url: string, options: RequestInit) => {
        if (fetch.mock.calls.length === 1) {
          return Promise.resolve(queryPage([message], "cursor-1", true));
        }
        return new Promise<Response>((_resolve, reject) => {
          const signal = options.signal as AbortSignal;
          signal.addEventListener(
            "abort",
            () => {
              prefetchAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      });
      vi.stubGlobal("fetch", fetch);

      const iterator = inboxes.query(inboxUrl, {
        channels: ["test"],
        schema: {},
      });
      expect((await iterator.next()).value).toEqual(message);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      expect(fetch.mock.calls[1][0]).toBe(`${inboxUrl}/query`);
      expect(dagCborDecode(fetch.mock.calls[1][1]!.body as Uint8Array)).toEqual({
        cursor: "cursor-1",
      });
      await iterator.return({ cursor: "" });
      expect(prefetchAborted).toBe(true);
      await vi.waitFor(() => expect(held).toBe(0));
    });

    test("reports a cursor that expires after the first page", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(queryPage([message], "cursor-1", true))
        .mockResolvedValueOnce(new Response("stale", { status: 410 }));
      vi.stubGlobal("fetch", fetch);

      const iterator = new InboxHistory(new Inboxes(), 1).query(inboxUrl, {
        channels: ["test"],
        schema: {},
      });
      expect((await iterator.next()).value).toEqual(message);
      await expect(iterator.next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    test("a reset in another tab invalidates the stream before it can commit", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      let cacheKey = "";
      enableLockPath(
        async (name: string, _options: unknown, work: () => Promise<unknown>) => {
          cacheKey = name.slice("graffiti:inbox:".length);
          return work();
        },
      );
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(queryPage([], "cursor-1"))
          .mockResolvedValueOnce(queryPage([message], "cursor-2")),
      );
      const filter = { channels: ["test"], schema: {} };
      expect((await inboxes.query(inboxUrl, filter).next()).done).toBe(true);
      const iterator = inboxes.query(inboxUrl, filter);
      expect((await iterator.next()).value).toEqual(message);
      await inboxes.deleteCachedQuery(cacheKey);
      await expect(iterator.next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    });

    test("closing before exhaustion leaves the original cursor available for a retry", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(queryPage([], "start"))
        .mockResolvedValueOnce(queryPage([message], "partial"))
        .mockResolvedValueOnce(queryPage([message], "complete"));
      vi.stubGlobal("fetch", fetch);
      const history = new InboxHistory(new Inboxes(), 1);
      const initial = await history
        .query(inboxUrl, { channels: ["garden"], schema: {} })
        .next();
      assert(initial.done);
      const resume = () => history.query(inboxUrl, initial.value);
      for await (const item of resume()) {
        expect(item).toEqual(message);
        break;
      }
      expect(await Array.fromAsync(resume())).toEqual([message]);
      for (const [, request] of fetch.mock.calls.slice(1))
        expect(dagCborDecode(request.body)).toEqual({ cursor: "start" });
    });

    test("two tabs share the completed poll, including when a new message arrives", async () => {
      mockCacheStorage();
      const later = { ...message, messageId: "later" };
      const fetch = vi.fn(async () => queryPage([message], "first"));
      vi.stubGlobal("fetch", fetch);
      const filter = { channels: ["garden"], schema: {} };
      const read = () => new InboxHistory(new Inboxes(), 32).query(inboxUrl, filter);
      const first = read();
      const other = read();
      const [a, b] = await Promise.all([first.next(), other.next()]);
      expect(a.value).toMatchObject(body);
      expect(b.value).toMatchObject(body);
      const end = await first.next();
      assert(end.done);
      expect(await other.next()).toEqual(end);
      expect(fetch).toHaveBeenCalledOnce();
      fetch.mockImplementation(async () => queryPage([later], "second"));
      const history = new InboxHistory(new Inboxes());
      expect(await Array.fromAsync(history.query(inboxUrl, end.value))).toEqual([
        later,
      ]);
    });

    test("clients sharing a cache join a scan beyond the first batch", async () => {
      mockCacheStorage();
      const items = Array.from({ length: 250 }, (_, i) => ({
        ...message,
        messageId: String(i),
      }));
      const query = vi.fn(async function* () {
        yield* items;
        return { cursor: "end" };
      });
      const read = () =>
        new InboxHistory({ query }).query(
          inboxUrl,
          { channels: ["garden"], schema: {} },
          { token: "token" },
        );
      const first = read();
      const second = read();
      expect((await first.next()).value).toEqual(items[0]);
      expect((await second.next()).value).toEqual(items[0]);
      await first.return({ cursor: "" });
      expect(await Array.fromAsync(second)).toEqual(items.slice(1));
      expect(query).toHaveBeenCalledOnce();
    });

    test.each([true, false])(
      "overlapping polls keep each reader's position (longer poll finishes first: %s)",
      async (longerFirst) => {
        const store = await createMessageStore();
        const history = () => new InboxHistory(new Inboxes(), 1, async () => store);
        const filter = { channels: ["garden"], schema: {} };
        const later = { ...message, messageId: "later" };
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(queryPage([message], "short"))
          .mockResolvedValueOnce(queryPage([message, later], "long"))
          .mockImplementation(async () => queryPage([], "done"));
        vi.stubGlobal("fetch", fetch);
        const short = history().query(inboxUrl, filter);
        const long = history().query(inboxUrl, filter);
        expect(await short.next()).toEqual(await long.next());
        expect((await long.next()).value).toEqual(later);
        const first = await (longerFirst ? long : short).next();
        const second = await (longerFirst ? short : long).next();
        assert(first.done && second.done);
        const resume = ({ cursor }: { cursor: string }) =>
          Array.fromAsync(history().query(inboxUrl, { cursor }));
        expect(await resume(longerFirst ? second.value : first.value)).toEqual([
          { messageId: later.messageId, payload: later.payload },
        ]);
        expect(await resume(longerFirst ? first.value : second.value)).toEqual([]);
        expect(dagCborDecode(fetch.mock.calls[2][1].body)).toEqual({ cursor: "long" });
      },
    );

    test("two clients that finish the same scan can use the same checkpoint", async () => {
      const store = await createMessageStore();
      const adapter = new Inboxes();
      const history = () => new InboxHistory(adapter, 1, async () => store);
      const filter = { channels: ["garden"], schema: {} };
      const fetch = vi.fn(async () => queryPage([message], "complete"));
      vi.stubGlobal("fetch", fetch);
      const first = history().query(inboxUrl, filter, { token: "owner" });
      const other = history().query(inboxUrl, filter, { token: "owner" });
      expect(await first.next()).toEqual(await other.next());
      const end = await first.next();
      expect(end.done).toBe(true);
      expect(await other.next()).toEqual(end);
    });

    test("a later query reads messages from the cached server cursor", async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(queryPage([message], "cursor-1"))
        .mockResolvedValueOnce(queryPage([], "cursor-2"));
      vi.stubGlobal("fetch", fetch);
      const inboxes = new InboxHistory(new Inboxes());
      const channels = ["test"];

      const first = inboxes.query(inboxUrl, { channels, schema: {} });
      expect((await first.next()).value).toEqual(message);
      expect((await first.next()).done).toBe(true);

      const second = inboxes.query(inboxUrl, { channels, schema: {} });
      expect((await second.next()).value).toEqual(body);
      expect((await second.next()).done).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1][0]).toBe(`${inboxUrl}/query`);
      expect(dagCborDecode(fetch.mock.calls[1][1]!.body as Uint8Array)).toEqual({
        cursor: "cursor-1",
      });
    });

    test("does not hold the query lock while a message is yielded", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      let held = false;
      enableLockPath(
        vi.fn(
          async (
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
          },
        ),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => queryPage([message], "cursor-1")),
      );

      const iterator = inboxes.query(inboxUrl, {
        channels: ["test"],
        schema: {},
      });
      try {
        expect((await iterator.next()).value).toEqual(message);
        expect(held).toBe(false);
      } finally {
        await iterator.return({ cursor: "" });
      }
    });

    test("closing a yielded query leaves no lock held", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      let held = false;
      enableLockPath(
        vi.fn(
          async (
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
          },
        ),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => queryPage([message], "cursor-1")),
      );

      const iterator = inboxes.query(inboxUrl, {
        channels: ["test"],
        schema: {},
      });
      expect((await iterator.next()).value).toEqual(message);
      expect(held).toBe(false);
      await iterator.return({ cursor: "" });
      expect(held).toBe(false);
    });

    test("concurrent queries reuse a page fetched under the lock", async () => {
      const inboxes = new TestInboxHistory();
      await inboxes.prepareCache();
      let releasePrevious = Promise.resolve();
      let requests = 0;
      let bothRequested!: () => void;
      const ready = new Promise<void>((resolve) => {
        bothRequested = resolve;
      });
      enableLockPath(
        vi.fn(
          async (
            key: string,
            _options: { signal?: AbortSignal },
            callback: (lock: Lock) => Promise<unknown>,
          ) => {
            requests++;
            if (requests === 2) bothRequested();
            const previous = releasePrevious;
            let release!: () => void;
            releasePrevious = new Promise<void>((resolve) => {
              release = resolve;
            });
            await previous;
            try {
              return await callback({ name: key, mode: "exclusive" });
            } finally {
              release();
            }
          },
        ),
      );
      const nextMessage = { ...message, messageId: "message-2" };
      const fetch = vi.fn(async () => {
        await ready;
        return fetch.mock.calls.length === 1
          ? queryPage([message], "cursor-1", true)
          : queryPage([nextMessage], "cursor-2");
      });
      vi.stubGlobal("fetch", fetch);

      const channels = ["test"];
      const first = inboxes.query(inboxUrl, { channels, schema: {} });
      const second = inboxes.query(inboxUrl, { channels, schema: {} });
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
