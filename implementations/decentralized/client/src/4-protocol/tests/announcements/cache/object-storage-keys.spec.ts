import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockCacheStorage } from "./mock-cache-storage.js";
import { ObjectStorageKeys } from "../../../src/announcements/object-storage-keys.js";

const url = "graffiti:object";
const original = { key: "original", size: 123 };
const replacement = { key: "replacement", size: 123 };

afterEach(() => vi.unstubAllGlobals());

describe.each(["cache", "memory"])("Object storage keys (%s)", (storage) => {
  beforeEach(() => {
    if (storage === "cache") mockCacheStorage();
    else vi.stubGlobal("caches", undefined);
  });

  test("a rollback rejects a read that started before the first verification", async () => {
    const writer = new ObjectStorageKeys();
    const reader = storage === "memory" ? writer : new ObjectStorageKeys();
    const pending = await reader.lookup(url);
    await writer.retire(url, "original");
    await writer.retire(url, "second-failed-upload");
    expect(await reader.remember(pending, original)).toBe(false);
    expect((await reader.lookup(url)).storageReferences).toBeUndefined();
    expect(await reader.remember(await reader.lookup(url), replacement)).toBe(true);
    expect((await writer.lookup(url)).storageReferences).toEqual([replacement]);
  });

  test("a deletion rejects a stale result but accepts fresh proof at the same key", async () => {
    const first = new ObjectStorageKeys();
    const second = storage === "memory" ? first : new ObjectStorageKeys();
    await first.remember(await first.lookup(url), original);
    const pending = await second.lookup(url);
    expect(await first.retire(url, "original")).toBe(true);
    expect(await second.remember(pending, original)).toBe(false);
    const fresh = await second.lookup(url);
    expect(fresh.storageReferences).toEqual([]);
    expect(await second.remember(fresh, original)).toBe(true);
    expect((await first.lookup(url)).storageReferences).toEqual([original]);
  });

  test("a late miss leaves the new key and other URLs alone", async () => {
    const cache = new ObjectStorageKeys();
    const otherUrl = "graffiti:other";
    await cache.remember(await cache.lookup(url), original);
    await cache.remember(await cache.lookup(url), replacement);
    await cache.remember(await cache.lookup(otherUrl), original);
    expect(await cache.retire(url, "original")).toBe(false);
    expect((await cache.lookup(url)).storageReferences).toEqual([replacement]);
    expect((await cache.lookup(otherUrl)).storageReferences).toEqual([original]);
  });

  test("concurrent verification cannot undo a deletion", async () => {
    const first = new ObjectStorageKeys();
    const second = storage === "memory" ? first : new ObjectStorageKeys();
    await first.remember(await first.lookup(url), original);
    const pending = await second.lookup(url);
    await Promise.all([
      first.retire(url, "original"),
      second.remember(pending, original),
    ]);
    expect((await first.lookup(url)).storageReferences).toEqual([]);
    expect(await second.remember(pending, original)).toBe(false);
  });

  test("verifying the same key again does not reorder storage keys", async () => {
    const cache = new ObjectStorageKeys();
    await cache.remember(await cache.lookup(url), original);
    await cache.remember(await cache.lookup(url), replacement);
    await cache.remember(await cache.lookup(url), original);
    expect((await cache.lookup(url)).storageReferences).toEqual([
      replacement,
      original,
    ]);
  });

  test("a late read cannot restore a key added and removed during verification", async () => {
    const keys = new ObjectStorageKeys();
    await keys.remember(await keys.lookup(url), original);
    const pending = await keys.lookup(url);

    // Both snapshots contain only the original key. In between, another
    // reader verified the replacement and then found it missing.
    await keys.remember(await keys.lookup(url), replacement);
    await keys.retire(url, replacement.key);
    expect((await keys.lookup(url)).storageReferences).toEqual(
      pending.storageReferences,
    );
    expect(await keys.remember(pending, replacement)).toBe(false);
  });
});
