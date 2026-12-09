import { afterEach, assert, beforeEach, describe, expect, test, vi } from "vitest";
import { encode } from "@ipld/dag-cbor";
import { mockCacheStorage } from "./mock-cache-storage.js";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import {
  createMessageStore,
  encodeMessageBody,
  replayQuery,
  storeQueryPage,
  type MessageStore,
  type CacheQueryValue,
} from "../../src/discovery/message-store.js";
import type { InboxMessage } from "../../../1-services/index.js";

const inboxUrl = "https://example.test/inbox";
const queryKey = "test-query";

function message(index: number): InboxMessage {
  return {
    messageId: `message-${index}`,
    body: {
      tags: [new Uint8Array([index % 256])],
      payload: new Uint8Array([1, 2, 3]),
      object: {
        url: `https://example.test/object/${index}`,
        actor: "did:example:test",
        channels: ["test"],
        value: { index },
      },
    },
  };
}

async function seed(store: MessageStore, count: number): Promise<CacheQueryValue> {
  return storeQueryPage(store, inboxUrl, queryKey, undefined, {
    results: Array.from({ length: count }, (_, index) => message(index)),
    cursor: "server-cursor",
    hasMore: false,
  });
}

describe("Inbox cache replay", () => {
  let caches: ReturnType<typeof mockCacheStorage>;
  beforeEach(() => {
    caches = mockCacheStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("preserves order, duplicate IDs and continuation offsets", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 300);
    query.messageIds = ["message-299", ...query.messageIds, "message-128"];

    const result = await replayQuery(store, inboxUrl, queryKey, query, 1);
    expect(result.map((entry) => entry.messageId)).toEqual(query.messageIds.slice(1));
    expect(result[128]).not.toBe(result[300]);
    expect(await replayQuery(store, inboxUrl, queryKey, query, 302)).toEqual([]);
    expect(await replayQuery(store, inboxUrl, queryKey, query, 301)).toEqual([
      message(128),
    ]);
  });

  test("keeps queued reads ahead of later writes", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 300);
    const firstReplay = replayQuery(store, inboxUrl, queryKey, query);
    const remove = store.deleteMessage(inboxUrl, "message-299");

    expect((await firstReplay)[299]).toEqual(message(299));
    await remove;
    await expect(replayQuery(store, inboxUrl, queryKey, query)).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("preserves v3 message records and the bytes used for verification", async () => {
    const store = await createMessageStore();
    const cache = caches("graffiti-inbox-messages-v3");
    const entry = message(1);
    const { tags, object, payload } = entry.body;
    const legacyBody = { t: tags, o: object, m: payload };
    const legacyBytes = encode({ id: entry.messageId, m: legacyBody }).slice();

    await store.setMessages(inboxUrl, [{ ...entry, pinnedByMe: true }]);
    const [[key, written]] = cache.put.mock.calls;
    expect(new Uint8Array(await written.arrayBuffer())).toEqual(legacyBytes);
    expect(await encodeMessageBody(entry.body)).toEqual(encode(legacyBody));

    await cache.put(key, new Response(legacyBytes));
    expect(await store.getMessage(inboxUrl, entry.messageId)).toEqual(entry);
  });

  test("does not retain account-specific pin state in the shared message cache", async () => {
    const store = await createMessageStore();
    const original = message(0);
    const pinned = { ...original, pinnedByMe: true };
    const query = await storeQueryPage(store, inboxUrl, queryKey, undefined, {
      results: [pinned], cursor: "server-cursor", hasMore: false,
    });
    // Another account can replay these bodies, but must not inherit this pin.
    expect(await replayQuery(store, inboxUrl, queryKey, query)).toEqual([original]);
    expect(pinned.pinnedByMe).toBe(true);
    await store.setMessages(inboxUrl, [{ ...original, pinnedByMe: false }]);
    expect(await store.getMessage(inboxUrl, original.messageId)).toEqual(original);
  });

  test.each(["cache", "memory"])("mutating returned messages cannot change later replays (%s)", async storage => {
    if (storage === "memory") vi.stubGlobal("caches", undefined);
    const store = await createMessageStore();
    const query = await seed(store, 129);
    const result = await replayQuery(store, inboxUrl, queryKey, query);
    result[128].body.payload[0] = 99;
    result[128].body.object.value.index = -1;
    expect((await replayQuery(store, inboxUrl, queryKey, query))[128]).toEqual(
      message(128),
    );
  });

  test.each(["cache", "memory"])("retains payloads independently of query histories and rejects changed bodies (%s)", async storage => {
    if (storage === "memory") vi.stubGlobal("caches", undefined);
    const store = await createMessageStore();
    const original = message(0);
    original.body.object.value.data = new Blob([Uint8Array.of(1)]);
    await storeQueryPage(store, inboxUrl, queryKey, undefined, {
      results: [original], cursor: "server-cursor", hasMore: false,
    });
    // Expiring a query must not erase a message still referenced by Graffiti.
    await store.deleteQuery(queryKey);
    const cached = await store.getMessage(inboxUrl, original.messageId);
    const blob = cached?.body.object.value.data;
    assert(blob instanceof Blob);
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(1));
    // Repeating the same immutable announcement is harmless.
    await store.setMessages(inboxUrl, [structuredClone(original)]);
    const changed = message(0);
    changed.body.object.value.data = new Blob([Uint8Array.of(2)]);
    await expect(storeQueryPage(store, inboxUrl, queryKey, undefined, {
      results: [changed], cursor: "changed-body", hasMore: false,
    })).rejects.toThrow("Inbox changed an existing announcement");
    expect(await store.getQuery(queryKey)).toBeUndefined();
    expect(await store.getMessage(inboxUrl, original.messageId)).toEqual(original);
  });

  test("rejects conflicting copies of a new ID in the same page", async () => {
    const store = await createMessageStore();
    const first = message(0);
    const second = { ...message(1), messageId: first.messageId };
    await expect(storeQueryPage(store, inboxUrl, queryKey, undefined, {
      results: [first, second], cursor: "server-cursor", hasMore: false,
    })).rejects.toThrow("Inbox changed an existing announcement");
    expect(await store.getMessage(inboxUrl, first.messageId)).toBeUndefined();
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });

  test("invalidates a missing cached message", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 129);
    const messageId = "message-128";
    await store.deleteMessage(inboxUrl, messageId);

    // Missing payloads invalidate their history rather than looking like
    // an empty result.
    await expect(replayQuery(store, inboxUrl, queryKey, query, 128))
      .rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });

  test("rejects failed reads without partial results", async () => {
    const store = await createMessageStore();
    const query = await seed(store, 129);
    caches("graffiti-inbox-messages-v3").match.mockRejectedValueOnce(new DOMException("Read failed", "AbortError"));

    await expect(replayQuery(store, inboxUrl, queryKey, query)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(await store.getQuery(queryKey)).toEqual(query);
  });

  test("keeps the previous cursor when only part of a page can be saved", async () => {
    const store = await createMessageStore();
    const previous = await seed(store, 1);
    const page = { results: [message(1), message(2)], cursor: "next-page", hasMore: false };
    const cache = caches("graffiti-inbox-messages-v3");
    cache.put.mockRejectedValueOnce(
      new DOMException("Cache full", "QuotaExceededError"),
    );

    await expect(storeQueryPage(store, inboxUrl, queryKey, previous, page))
      .rejects.toMatchObject({ name: "QuotaExceededError" });
    expect(await store.getQuery(queryKey)).toEqual(previous);
    // The other write finished before releasing the lock. Retrying the
    // same page must safely reuse it and then advance the query.
    expect(await store.getMessage(inboxUrl, "message-2")).toEqual(message(2));
    cache.put.mockClear();
    const retried = await storeQueryPage(store, inboxUrl, queryKey, previous, page);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(await replayQuery(store, inboxUrl, queryKey, retried)).toEqual([
      message(0), message(1), message(2),
    ]);
    expect((await store.getQuery(queryKey))?.cursor).toBe("next-page");
  });

  test("supports replay and missing records in the memory fallback", async () => {
    vi.stubGlobal("caches", undefined);
    const store = await createMessageStore();
    const query = await seed(store, 300);
    const result = await replayQuery(store, inboxUrl, queryKey, query, 128);
    expect(result.map((entry) => entry.messageId)).toEqual(query.messageIds.slice(128));
    await store.deleteMessage(inboxUrl, "message-299");
    await expect(replayQuery(store, inboxUrl, queryKey, query)).rejects.toThrow(
      "Cache out of sync",
    );
    expect(await store.getQuery(queryKey)).toBeUndefined();
  });
});
