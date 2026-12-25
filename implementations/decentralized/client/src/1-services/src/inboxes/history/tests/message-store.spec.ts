import { decode } from "@ipld/dag-cbor";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { mockCacheStorage } from "../../../../../0-shared/tests/mock-cache-storage.js";
import type { InboxMessage } from "../../../../index.js";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import {
  createMessageStore,
  replayQuery,
  commitQuery,
  type MessageStore,
  type MessageBody,
  inboxCacheName,
  type CacheQueryValue,
} from "../message-store.js";

const inboxUrl = "https://example.test/inbox";
const queryKey = "test-query";

function replayAll(...args: Parameters<typeof replayQuery>) {
  return Array.fromAsync(replayQuery(...args));
}

function message(index: number): MessageBody {
  return {
    messageId: `message-${index}`,
    payload: new Uint8Array([index % 256, 2, 3]),
  };
}

async function storeQuery(
  store: MessageStore,
  endpoint: string,
  key: string,
  previous: CacheQueryValue | undefined,
  { results, cursor }: { results: InboxMessage[]; cursor: string },
) {
  await store.setMessages(endpoint, results);
  return commitQuery(
    store,
    key,
    previous,
    results.map((entry) => entry.messageId),
    cursor,
  );
}

async function seed(store: MessageStore, count: number): Promise<CacheQueryValue> {
  return storeQuery(store, inboxUrl, queryKey, undefined, {
    results: Array.from({ length: count }, (_, index) => message(index)),
    cursor: "server-cursor",
  });
}

describe("Inbox cache replay", () => {
  let caches: ReturnType<typeof mockCacheStorage>;
  beforeEach(() => {
    caches = mockCacheStorage(inboxCacheName);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("preserves order, duplicate IDs and continuation offsets", async () => {
    const store = await createMessageStore();
    const items = Array.from({ length: 300 }, (_, i) => message(i));
    const results = [message(299), ...items, message(128)];
    const query = await storeQuery(store, inboxUrl, queryKey, undefined, {
      results,
      cursor: "end",
    });

    const result = await replayAll(store, inboxUrl, queryKey, query, 1);
    expect(result.map((entry) => entry.messageId)).toEqual(
      results.slice(1).map((item) => item.messageId),
    );
    expect(result[128]).not.toBe(result[300]);
    expect(await replayAll(store, inboxUrl, queryKey, query, 302)).toEqual([]);
    expect(await replayAll(store, inboxUrl, queryKey, query, 301)).toEqual([
      message(128),
    ]);
  });

  test("idle polling only updates the checkpoint, and an old cursor reads just its suffix", async () => {
    const store = await createMessageStore();
    const first = await seed(store, 300);
    const blocks = caches("query-ids");
    blocks.match.mockClear();
    blocks.put.mockClear();
    const next = await commitQuery(store, queryKey, first, [], "idle");
    expect(next).not.toHaveProperty("messageIds");
    expect(await replayAll(store, inboxUrl, queryKey, next, first.count)).toEqual([]);
    expect(blocks.match).not.toHaveBeenCalled();
    expect(blocks.put).not.toHaveBeenCalled();

    const latest = await storeQuery(store, inboxUrl, queryKey, next, {
      results: [message(300)],
      cursor: "advanced",
    });
    expect(blocks.put).toHaveBeenCalledOnce();
    blocks.match.mockClear();
    expect(await replayAll(store, inboxUrl, queryKey, latest, first.count)).toEqual([
      message(300),
    ]);
    expect(blocks.match).toHaveBeenCalledOnce();
  });

  test("a failed checkpoint leaves appended IDs invisible and a retry replaces them", async () => {
    const store = await createMessageStore();
    const first = await seed(store, 255);
    caches("queries").put.mockRejectedValueOnce(new Error("quota"));
    await expect(
      storeQuery(store, inboxUrl, queryKey, first, {
        results: [message(255), message(256)],
        cursor: "abandoned",
      }),
    ).rejects.toThrow("quota");
    expect(await store.getQuery(queryKey)).toEqual(first);
    expect(await replayAll(store, inboxUrl, queryKey, first, 254)).toEqual([
      message(254),
    ]);
    const retry = await storeQuery(store, inboxUrl, queryKey, first, {
      results: [message(300), message(301)],
      cursor: "retry",
    });
    expect(await replayAll(store, inboxUrl, queryKey, retry, 254)).toEqual([
      message(254),
      message(300),
      message(301),
    ]);
  });

  test("overlapping polls must agree beyond the first ID block", async () => {
    const store = await createMessageStore();
    const previous = await seed(store, 250);
    const arrivals = Array.from({ length: 12 }, (_, i) => message(250 + i));
    const current = await storeQuery(store, inboxUrl, queryKey, previous, {
      results: arrivals,
      cursor: "first",
    });
    const competing = (results: MessageBody[]) =>
      storeQuery(store, inboxUrl, queryKey, previous, { results, cursor: "other" });
    await expect(competing([...arrivals.slice(0, 10), message(300)])).rejects.toThrow(
      GraffitiErrorCursorExpired,
    );
    expect(await store.getQuery(queryKey)).toEqual(current);
    const next = await competing([...arrivals, message(262)]);
    expect(await replayAll(store, inboxUrl, queryKey, next, current.count)).toEqual([
      message(262),
    ]);
  });

  test("evicting an ID block expires the affected history", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 3);
    caches("query-ids").entries.clear();
    await expect(replayAll(store, inboxUrl, queryKey, query)).rejects.toBeInstanceOf(
      GraffitiErrorCursorExpired,
    );
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });

  test("early closure leaves later batches and ID blocks unread", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 300);
    const blocks = caches("query-ids").match.mockClear();
    const bodies = caches("messages").match.mockClear();
    const replay = replayQuery(store, inboxUrl, queryKey, query);
    expect((await replay.next()).value).toEqual(message(0));
    expect(blocks).toHaveBeenCalledOnce();
    const loaded = bodies.mock.calls.length;
    expect(loaded).toBeLessThan(query.count);
    await replay.return(undefined);
    expect(blocks).toHaveBeenCalledOnce();
    expect(bodies).toHaveBeenCalledTimes(loaded);
    expect(await store.getQuery(queryKey)).toEqual(query);
  });

  test("a paused replay releases its lock and detects later eviction", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 300);
    const replay = replayQuery(store, inboxUrl, queryKey, query);
    expect((await replay.next()).value).toEqual(message(0));
    // A writer can run between batches. A missing later body must expire
    // the cursor even though earlier messages were already delivered.
    await store.deleteMessage(inboxUrl, "message-299");
    await expect(Array.fromAsync(replay)).rejects.toBeInstanceOf(
      GraffitiErrorCursorExpired,
    );
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });

  test("keeps a queued batch of reads ahead of later writes", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 2);
    const queued = store.getMessages(inboxUrl, ["message-0", "message-1"]);
    const remove = store.deleteMessage(inboxUrl, "message-1");
    expect(await queued).toEqual([message(0), message(1)]);
    await remove;
    await expect(replayAll(store, inboxUrl, queryKey, query)).rejects.toBeInstanceOf(
      GraffitiErrorCursorExpired,
    );
  });

  test("persists only the reference and opaque payload", async () => {
    const store = await createMessageStore();
    const entry = message(1);
    await store.setMessages(inboxUrl, [entry]);
    expect(await store.getMessage(inboxUrl, entry.messageId)).toEqual(entry);
    const [written] = caches("messages").entries.values();
    expect(decode(await written.arrayBuffer())).toEqual(entry);
  });

  test("does not retain account-specific pin state in the shared message cache", async () => {
    const store = await createMessageStore();
    const original = message(0);
    const pinned = { ...original, pinnedByMe: true };
    const query = await storeQuery(store, inboxUrl, queryKey, undefined, {
      results: [pinned],
      cursor: "server-cursor",
    });
    // Another account can replay these bodies, but must not inherit this pin.
    expect(await replayAll(store, inboxUrl, queryKey, query)).toEqual([original]);
    expect(pinned.pinnedByMe).toBe(true);
    await store.setMessages(inboxUrl, [{ ...original, pinnedByMe: false }]);
    expect(await store.getMessage(inboxUrl, original.messageId)).toEqual(original);
  });

  test.each(["cache", "memory"])(
    "mutating returned messages cannot change later replays (%s)",
    async (storage) => {
      if (storage === "memory") vi.stubGlobal("caches", undefined);
      const store = await createMessageStore();
      const query = await seed(store, 129);
      const result = await replayAll(store, inboxUrl, queryKey, query);
      const item = result[128];
      item.payload[0] = 99;
      expect((await replayAll(store, inboxUrl, queryKey, query))[128]).toEqual(
        message(128),
      );
    },
  );

  test.each(["cache", "memory"])(
    "retains payloads independently of query histories and rejects changed bodies (%s)",
    async (storage) => {
      if (storage === "memory") vi.stubGlobal("caches", undefined);
      const store = await createMessageStore();
      const original = message(0);
      original.payload = Uint8Array.of(1);
      await storeQuery(store, inboxUrl, queryKey, undefined, {
        results: [original],
        cursor: "server-cursor",
      });
      // Expiring a query must not erase a message still referenced by Graffiti.
      await store.deleteQuery(queryKey);
      const cached = await store.getMessage(inboxUrl, original.messageId);
      expect(cached?.payload).toEqual(Uint8Array.of(1));
      // Repeating the same immutable announcement is harmless.
      await store.setMessages(inboxUrl, [structuredClone(original)]);
      const changed = message(0);
      changed.payload = Uint8Array.of(2);
      await expect(
        storeQuery(store, inboxUrl, queryKey, undefined, {
          results: [changed],
          cursor: "changed-body",
        }),
      ).rejects.toThrow("Inbox changed an existing announcement");
      expect(await store.getQuery(queryKey)).toBeUndefined();
      expect(await store.getMessage(inboxUrl, original.messageId)).toEqual(original);
    },
  );

  test("rejects conflicting copies of a new ID in a stream and retains the first body", async () => {
    const store = await createMessageStore();
    const first = message(0);
    const second = { ...message(1), messageId: first.messageId };
    await expect(
      storeQuery(store, inboxUrl, queryKey, undefined, {
        results: [first, second],
        cursor: "server-cursor",
      }),
    ).rejects.toThrow("Inbox changed an existing announcement");
    expect(await store.getMessage(inboxUrl, first.messageId)).toEqual(first);
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });

  test("invalidates a missing cached message", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 129);
    const messageId = "message-128";
    await store.deleteMessage(inboxUrl, messageId);

    // Missing payloads invalidate their history rather than looking like
    // an empty result.
    await expect(
      replayAll(store, inboxUrl, queryKey, query, 128),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });

  test("rejects failed reads without partial results", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 129);
    caches("messages").match.mockRejectedValueOnce(
      new DOMException("Read failed", "AbortError"),
    );

    await expect(replayAll(store, inboxUrl, queryKey, query)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await store.getQuery(queryKey)).toEqual(query);
  });

  test("keeps the previous cursor when a stream fails partway through", async () => {
    const store = await createMessageStore();
    const previous = await seed(store, 1);
    const stream = {
      results: [message(1), message(2)],
      cursor: "next-page",
    };
    const cache = caches("messages");
    cache.put
      .mockImplementationOnce(cache.put.getMockImplementation()!)
      .mockRejectedValueOnce(new DOMException("Cache full", "QuotaExceededError"));

    await expect(
      storeQuery(store, inboxUrl, queryKey, previous, stream),
    ).rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(await store.getQuery(queryKey)).toEqual(previous);
    // Retrying the stream reuses the first body before advancing the cursor.
    expect(await store.getMessage(inboxUrl, "message-1")).toEqual(message(1));
    expect(await store.getMessage(inboxUrl, "message-2")).toBeUndefined();
    cache.put.mockClear();
    const retried = await storeQuery(store, inboxUrl, queryKey, previous, stream);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(await replayAll(store, inboxUrl, queryKey, retried)).toEqual([
      message(0),
      message(1),
      message(2),
    ]);
    expect((await store.getQuery(queryKey))?.cursor).toBe("next-page");
  });

  test("supports replay and missing records in the memory fallback", async () => {
    vi.stubGlobal("caches", undefined);
    const store = await createMessageStore();
    const query = await seed(store, 300);
    const result = await replayAll(store, inboxUrl, queryKey, query, 128);
    expect(result).toEqual(Array.from({ length: 172 }, (_, i) => message(i + 128)));
    await store.deleteMessage(inboxUrl, "message-299");
    await expect(replayAll(store, inboxUrl, queryKey, query)).rejects.toThrow(
      "Missing inbox message",
    );
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });
});
