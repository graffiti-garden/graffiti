import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockCacheStorage } from "./mock-cache-storage.js";
import {
  AnnouncementCache,
  type Message,
} from "../../../src/announcements/cache/index.js";

const url = "graffiti:object";
const message = {
  scope: null,
  inbox: "https://example.test/inbox",
  storageKey: "original-key",
  id: "announcement",
  payload: new Uint8Array([1]),
};

async function openEntry(cache: AnnouncementCache, copy: Message, objectUrl = url) {
  const entry = await cache.open(objectUrl, copy);
  if (!entry || "deleted" in entry) throw new Error("Expected an open cache entry");
  return entry;
}

async function saveVerified(cache: AnnouncementCache, copy: Message, objectUrl = url) {
  const entry = await openEntry(cache, copy, objectUrl);
  return entry.save("verified");
}

test("an interrupted write cannot hide a receipt from a later deletion check", async () => {
  const stores = mockCacheStorage();
  try {
    const state = new AnnouncementCache();
    const first = message;
    const second = { ...first, id: "second" };
    await saveVerified(state, first);
    stores("verification-copies").put.mockRejectedValueOnce(new Error("Interrupted"));
    await expect(saveVerified(state, second)).rejects.toThrow("Interrupted");
    const reloaded = new AnnouncementCache();
    await saveVerified(reloaded, second);
    await reloaded.retireKey(url, first.storageKey);
    expect((await state.lookupUrl(url, null)).entries).toMatchObject([
      { id: first.id, status: "deleted" },
      { id: second.id, status: "deleted" },
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe.each(["cache", "memory"])("Verification state (%s)", (storage) => {
  beforeEach(() => {
    if (storage === "cache") mockCacheStorage();
    else vi.stubGlobal("caches", undefined);
  });
  afterEach(() => vi.unstubAllGlobals());

  test("publication IDs are scoped to the account and never count as verification", async () => {
    const cache = new AnnouncementCache();
    const reader = storage === "memory" ? cache : new AnnouncementCache();
    const actor = "did:example:author";
    const shared = "https://example.test/shared";
    await Promise.all([
      cache.rememberPublished(url, actor, message.inbox, message.id),
      reader.rememberPublished(url, actor, shared, message.id),
      cache.rememberPublished(url, actor, shared, "another"),
    ]);
    expect((await reader.lookupUrl(url, actor)).entries).toEqual([]);
    expect(await reader.takeDeletedIds(url, actor)).toEqual(new Map());

    await saveVerified(cache, { ...message, scope: actor });
    await cache.retireKey(url, message.storageKey);
    expect(await reader.takeDeletedIds(url, "did:example:other")).toEqual(new Map());
    expect(await reader.takeDeletedIds(url, actor)).toEqual(
      new Map([
        [message.inbox, new Set([message.id])],
        [shared, new Set([message.id, "another"])],
      ]),
    );
    // Cleanup consumes the extra IDs, retaining the receipt for tombstones.
    expect((await reader.lookupUrl(url, actor)).entries).toMatchObject([
      { id: message.id, verified: true, status: "deleted" },
    ]);
  });

  test("keeps verification when another consumer's earlier failed read finishes", async () => {
    const first = new AnnouncementCache();
    const second = storage === "memory" ? first : new AnnouncementCache();
    const initial = await openEntry(first, message);
    await initial.save("pending");
    const retry = await openEntry(first, message);
    await saveVerified(second, message);
    expect(await retry.save("pending")).toBe("verified");
    const { entries: snapshot } = await first.lookupUrl(url, null);
    snapshot[0].storageKey = "mutated";
    expect((await second.lookupUrl(url, null)).entries).toEqual([
      { ...message, status: "verified", verified: true },
    ]);
  });

  test("a stale read cannot undo a deletion, but a fresh verification can", async () => {
    const first = new AnnouncementCache();
    const second = storage === "memory" ? first : new AnnouncementCache();
    await saveVerified(first, message);
    // The other reader began its check before the deletion.
    const earlier = await openEntry(second, {
      ...message,
      scope: "did:example:reader",
    });
    await first.retireKey(url, message.storageKey);
    expect(await earlier.save("verified")).toBe("deleted");
    expect((await first.lookupUrl(url, null)).storageKey).toBeNull();
    const rotated = {
      ...message,
      storageKey: "new-key",
      id: "rotated",
      payload: new Uint8Array([2]),
    };
    const lookup = await openEntry(second, rotated);
    expect(lookup.canUseCachedBytes).toBe(false);
    await lookup.save("verified");
    expect((await first.lookupUrl(url, null)).storageKey).toBe(rotated.storageKey);
    // A stale download must leave no reusable verification for the other reader.
    expect((await first.lookupUrl(url, "did:example:reader")).entries).toEqual([]);
  });

  test("does not apply a cached verification to a changed message with the same ID", async () => {
    const cache = new AnnouncementCache();
    const forged = structuredClone(message);
    forged.payload = new Uint8Array([3]);
    const pending = await openEntry(cache, forged);
    await saveVerified(cache, message);
    await expect(cache.open(url, forged)).rejects.toThrow(
      "Inbox changed an existing announcement",
    );
    await expect(pending.save("pending")).rejects.toThrow(
      "Inbox changed an existing announcement",
    );
    expect((await cache.lookupUrl(url, null)).entries).toEqual([
      { ...message, status: "verified", verified: true },
    ]);
  });

  test("a late miss on a previous key leaves the new key and other URLs alone", async () => {
    const cache = new AnnouncementCache();
    const otherUrl = "graffiti:other";
    const replacement = { ...message, id: "moved", storageKey: "new-key" };
    await saveVerified(cache, message);
    await saveVerified(cache, replacement);
    await saveVerified(cache, message, otherUrl);

    expect(await cache.retireKey(url, message.storageKey)).toBe(false);
    expect((await cache.lookupUrl(url, null)).storageKey).toBe("new-key");
    expect((await cache.lookupUrl(otherUrl, null)).storageKey).toBe(message.storageKey);
    expect((await cache.lookupUrl(url, null)).entries.map((copy) => copy.id)).toEqual([
      message.id,
      replacement.id,
    ]);
  });

  test("does not lose deletion during a concurrent verification update", async () => {
    const first = new AnnouncementCache();
    const second = storage === "memory" ? first : new AnnouncementCache();
    await saveVerified(first, message);
    const earlier = await openEntry(second, { ...message, scope: "another reader" });
    await Promise.all([
      first.retireKey(url, message.storageKey),
      earlier.save("verified"),
    ]);
    for (const scope of [null, "another reader"]) {
      const copies = await first.lookupUrl(url, scope);
      expect(copies.storageKey).toBeNull();
      const replay = await second.open(url, { ...message, scope });
      if (copies.entries.length) expect(replay).toEqual({ deleted: true });
      else
        expect(replay).toMatchObject({ wasVerified: false, canUseCachedBytes: false });
    }
  });
});
