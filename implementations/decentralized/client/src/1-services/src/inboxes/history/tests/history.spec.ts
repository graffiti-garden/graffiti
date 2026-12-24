import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { GraffitiErrorUnauthorized, type Inboxes as InboxService } from "../../../../index.js";
import { personalInboxTests, sharedInboxTests } from "../../../../tests/index.js";
import { randomIndex, readMessages } from "../../../../tests/utils.js";
import { mockCacheStorage } from "../../../../../0-shared/tests/mock-cache-storage.js";
import {
  decentralizedSharedInbox,
  decentralizedTestUsers,
  useCloudflareTestEnvironment,
} from "../../../common/custom-cloudflare/tests/environment.js";
import { Inboxes as Transport } from "../../custom-cloudflare/index.js";
import {
  inboxUrl,
  message,
  cborResponse,
  queryPage,
} from "../../custom-cloudflare/tests/inbox-page.js";
import { Inboxes } from "../../index.js";
import { InboxHistory } from "../index.js";
import { createMessageStore } from "../message-store.js";

describe("Inboxes with history", () => {
  useCloudflareTestEnvironment();
  const [{ inboxEndpoint, token }, other] = decentralizedTestUsers;
  personalInboxTests(() => new Inboxes(), inboxEndpoint, token);
  sharedInboxTests(() => new Inboxes(), decentralizedSharedInbox, token, other.token);

  test("personal queries and exports require authorization", async () => {
    const inboxes = new Inboxes();
    const query = { url: randomIndex().url, schema: {} };
    await expect(
      inboxes.query(inboxEndpoint, query, { token: "invalid" }).next(),
    ).rejects.toBeInstanceOf(GraffitiErrorUnauthorized);
    await expect(inboxes.export(inboxEndpoint, "invalid").next()).rejects.toBeInstanceOf(
      GraffitiErrorUnauthorized,
    );
  });

  test("a channel continuation and an export span multiple pages", async () => {
    const inboxes = new Inboxes();
    const index = randomIndex();
    const filter = { channels: [crypto.randomUUID(), ...index.channels], schema: {} };
    const initial = await readMessages(inboxes.query(inboxEndpoint, filter, { token }));
    expect(initial.messages).toEqual([]);

    // Enough distinct messages to cross both page boundaries.
    const sent = new Set<string>();
    for (let i = 0; i < 211; i++) {
      sent.add(await inboxes.send(inboxEndpoint, index, Uint8Array.of(i)));
    }
    const { messages } = await readMessages(
      inboxes.query(inboxEndpoint, { cursor: initial.cursor }, { token }),
    );
    expect(messages).toHaveLength(sent.size);
    expect(new Set(messages.map((item) => item.messageId))).toEqual(sent);

    const exported = await Array.fromAsync(inboxes.export(inboxEndpoint, token));
    const ids = exported.map((item) => item.messageId).filter((id) => sent.has(id));
    expect(new Set(ids)).toEqual(sent);
  }, 100_000);
});

const filter = { channels: ["garden"], schema: {} };
const body = { messageId: message.messageId, payload: message.payload };
const later = { ...message, messageId: "later" };

async function* arrivals(messages = [message], cursor = "end") {
  yield* messages;
  return { cursor };
}

describe("Replaying inbox messages", () => {
  test("anonymous and empty-token reads share history, separately from signed-in reads", async () => {
    const query = vi.fn<InboxService["query"]>(() => arrivals());
    const history = new InboxHistory({ query });
    const read = (token?: string, refresh = false) =>
      Array.fromAsync(history.query(inboxUrl, filter, { token, refresh }));

    expect(await read("")).toEqual([message]);
    expect(await read()).toEqual([body]);
    expect(query).toHaveBeenCalledOnce();

    // A refreshed read resumes at the server cursor. A new grant starts over.
    query.mockReturnValueOnce(arrivals([], "next"));
    expect(await read(undefined, true)).toEqual([body]);
    expect(query).toHaveBeenLastCalledWith(inboxUrl, { cursor: "end" }, { token: undefined });
    expect(await read("owner")).toEqual([message]);
    expect(query).toHaveBeenLastCalledWith(inboxUrl, filter, { token: "owner" });
  });

  test("an empty result can also be reused until refreshed", async () => {
    const query = vi.fn(() => arrivals([]));
    const history = new InboxHistory({ query });
    const read = (refresh: boolean) =>
      Array.fromAsync(history.query(inboxUrl, filter, { refresh }));
    expect(await read(false)).toEqual([]);
    expect(await read(false)).toEqual([]);
    expect(query).toHaveBeenCalledOnce();
    await read(true);
    expect(query).toHaveBeenCalledTimes(2);
  });

  test("fresh pin hints belong to each arrival, not to the cached body", async () => {
    const first = { ...message, pinnedByMe: true };
    const query = vi.fn(() => arrivals([first, message]));
    const history = new InboxHistory({ query }, 1);
    const read = (refresh = true) => history.query(inboxUrl, filter, { refresh });

    const fast = read();
    expect((await fast.next()).value).toEqual(first);
    expect((await fast.next()).value).toEqual(message);
    const slow = read();
    expect((await slow.next()).value).toEqual(first);
    const end = await fast.next();
    expect(end.done).toBe(true);
    expect((await slow.next()).value).toEqual(message);
    expect(await slow.next()).toEqual(end);

    expect(await Array.fromAsync(read(false))).toEqual([body, body]);
    expect(query).toHaveBeenCalledOnce();
  });

  test("a fresh query can start over after the server expires its cursor", async () => {
    const query = vi.fn<InboxService["query"]>()
      .mockReturnValueOnce(arrivals())
      .mockImplementationOnce(async function* () { throw new GraffitiErrorCursorExpired(); })
      .mockReturnValueOnce(arrivals([]));
    const history = new InboxHistory({ query });
    const read = () => Array.fromAsync(history.query(inboxUrl, filter));
    expect(await read()).toEqual([message]);
    // The old message remains in the body cache, but must no longer replay.
    expect(await read()).toEqual([]);
    expect(query.mock.calls.map(([, request]) => request)).toEqual([
      filter, { cursor: "end" }, filter,
    ]);
  });

  test("a query that already yielded results reports expiration instead of restarting", async () => {
    const query = vi.fn(async function* () {
      yield message;
      throw new GraffitiErrorCursorExpired();
    });
    const stream = new InboxHistory({ query }, 1).query(inboxUrl, filter);
    expect((await stream.next()).value).toEqual(message);
    await expect(stream.next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    expect(query).toHaveBeenCalledOnce();
  });

  test("closing before exhaustion leaves the original cursor available for a retry", async () => {
    const query = vi.fn<InboxService["query"]>(() => arrivals())
      .mockReturnValueOnce(arrivals([], "start"));
    const history = new InboxHistory({ query }, 1);
    const initial = await readMessages(history.query(inboxUrl, filter));
    const resume = () => history.query(inboxUrl, { cursor: initial.cursor });
    const partial = resume();
    expect((await partial.next()).value).toEqual(message);
    await partial.return({ cursor: "" });
    expect(await Array.fromAsync(resume())).toEqual([message]);
    for (const [, request] of query.mock.calls.slice(1))
      expect(request).toEqual({ cursor: "start" });
  });
});

describe("Concurrent readers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("two tabs share the completed poll and can resume it for new arrivals", async () => {
    mockCacheStorage();
    // Hold the first response until both readers have requested the same
    // lock. Otherwise the second reader is free to start a new poll.
    const locks = vi.spyOn(navigator.locks, "request");
    const ready = Promise.withResolvers<void>();
    const query = vi.fn(async function* () {
      await ready.promise;
      return yield* arrivals();
    });
    const history = () => new InboxHistory({ query });
    const first = history().query(inboxUrl, filter);
    const second = history().query(inboxUrl, filter);
    const reading = Promise.all([first.next(), second.next()]);
    try {
      await vi.waitFor(() => expect(locks.mock.calls.length).toBeGreaterThan(1));
    } finally {
      ready.resolve();
    }
    const [a, b] = await reading;
    expect(a.value).toMatchObject(body);
    expect(b.value).toMatchObject(body);
    const end = await first.next();
    assert(end.done);
    expect(await second.next()).toEqual(end);
    expect(query).toHaveBeenCalledOnce();

    query.mockReturnValueOnce(arrivals([later]));
    const next = history().query(inboxUrl, end.value);
    expect(await Array.fromAsync(next)).toEqual([later]);
  });

  test("one reader can stop while another continues across batches", async () => {
    mockCacheStorage();
    const items = Array.from({ length: 250 }, (_, i) => ({
      ...message, messageId: String(i),
    }));
    const query = vi.fn(() => arrivals(items));
    const read = () => new InboxHistory({ query }).query(inboxUrl, filter);
    const first = read();
    const second = read();
    expect((await first.next()).value).toEqual(items[0]);
    expect((await second.next()).value).toEqual(items[0]);
    await first.return({ cursor: "" });
    expect(await Array.fromAsync(second)).toEqual(items.slice(1));
    expect(query).toHaveBeenCalledOnce();
  });

  test.each(["same", "short first", "long first"])(
    "overlapping polls keep each reader's position (%s)",
    async (order) => {
      // Independent scans share only their completed checkpoints.
      const store = await createMessageStore();
      const query = vi.fn<InboxService["query"]>(() => arrivals([]))
        .mockReturnValueOnce(arrivals([message], "short"))
        .mockReturnValueOnce(arrivals(order === "same" ? [message] : [message, later], "long"));
      const history = () => new InboxHistory({ query }, 1, async () => store);
      const short = history().query(inboxUrl, filter);
      const long = history().query(inboxUrl, filter);
      expect(await short.next()).toEqual(await long.next());
      if (order !== "same") expect((await long.next()).value).toEqual(later);

      const [first, second] = order === "long first" ? [long, short] : [short, long];
      const a = await first.next();
      const b = await second.next();
      assert(a.done && b.done);
      if (order === "same") {
        expect(a.value).toEqual(b.value);
        return;
      }

      const [earlier, latest] = first === short ? [a, b] : [b, a];
      expect(await Array.fromAsync(history().query(inboxUrl, earlier.value))).toEqual([
        { messageId: later.messageId, payload: later.payload },
      ]);
      expect(await Array.fromAsync(history().query(inboxUrl, latest.value))).toEqual([]);
      expect(query.mock.calls[2][1]).toEqual({ cursor: "long" });
    },
  );
});

// Use the real lock path with an isolated store. The callback tells us when
// another tab could write a checkpoint, without relying on a particular timer.
async function lockedHistory() {
  const store = await createMessageStore();
  let held = false;
  let key = "";
  const lock = vi.fn(async (name: string, _: unknown, work: () => Promise<unknown>) => {
    held = true;
    key = name.slice("graffiti:inbox:".length);
    try {
      return await work();
    } finally {
      held = false;
    }
  });
  vi.stubGlobal("navigator", { locks: { request: lock } });
  const history = new InboxHistory(new Transport(), 1, async () => ({ ...store, shared: true }));
  return {
    read: () => history.query(inboxUrl, filter),
    reset: () => store.deleteQuery(key),
    held: () => held,
    lock,
  };
}

describe("Inbox locks and failures", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.each(["request", "body", "CBOR", "shape"])(
    "releases the lock before backing off a failed %s and leaves the cursor alone",
    async (stage) => {
      const { read, held } = await lockedHistory();
      const failure = new Error("offline");
      const fetch = vi.fn<typeof globalThis.fetch>(async () => queryPage([message], "ok"))
        .mockImplementationOnce(async () => {
          if (stage === "body") return new Response(new ReadableStream({
            start(controller) { controller.error(failure); },
          }));
          if (stage === "CBOR") return new Response(Uint8Array.of(255));
          if (stage === "shape") return cborResponse({ results: null, hasMore: false, cursor: "bad" });
          throw failure;
        });
      vi.stubGlobal("fetch", fetch);
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const result = read().next();
      const failed = stage === "request" || stage === "body"
        ? expect(result).rejects.toBe(failure)
        : expect(result).rejects.toBeInstanceOf(Error);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      expect(held()).toBe(false);
      await vi.runAllTimersAsync();
      await failed;
      vi.useRealTimers();
      expect(await Array.fromAsync(read())).toEqual([message]);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  test("a failed lock request rejects the stream", async () => {
    const { read, lock } = await lockedHistory();
    const error = new Error("lock request failed");
    lock.mockRejectedValue(error);
    await expect(read().next()).rejects.toBe(error);
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    await expect(read().next()).rejects.toThrow("Timed out waiting for another tab");
  });

  test("a reset in another tab invalidates a scan before it can commit", async () => {
    const { read, reset } = await lockedHistory();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(queryPage([], "first"))
      .mockResolvedValueOnce(queryPage([message], "next")));
    expect(await Array.fromAsync(read())).toEqual([]);
    const stream = read();
    expect((await stream.next()).value).toEqual(message);
    await reset();
    await expect(stream.next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("a paused reader releases the lock and closing it cancels the prefetch", async () => {
    const { read, held } = await lockedHistory();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(queryPage([message], "first", true))
      .mockImplementationOnce((_, options) => new Promise((_, reject) => {
        const signal = options!.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    vi.stubGlobal("fetch", fetch);
    const stream = read();
    expect((await stream.next()).value).toEqual(message);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(held()).toBe(false);
    await stream.return({ cursor: "" });
    expect(fetch.mock.calls[1][1]!.signal!.aborted).toBe(true);
    expect(held()).toBe(false);
  });
});
