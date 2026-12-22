import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockCacheStorage } from "./mock-cache-storage.js";
import { ObjectStorageKeys } from "../../../src/announcements/object-storage-keys.js";

const url = "graffiti:object";
const original = "original";
const replacement = "replacement";

afterEach(() => vi.unstubAllGlobals());

describe.each(["cache", "memory"])("Object storage keys (%s)", (storage) => {
  let writer: ObjectStorageKeys;
  let reader: ObjectStorageKeys;

  beforeEach(() => {
    if (storage === "cache") mockCacheStorage();
    else vi.stubGlobal("caches", undefined);
    writer = new ObjectStorageKeys();
    reader = storage === "memory" ? writer : new ObjectStorageKeys();
  });

  test("a rollback can race the first verification", async () => {
    const read = await reader.lookup(url);
    await writer.forget(url, original);
    expect(await reader.remember(read, original)).toBe(false);
    expect((await reader.lookup(url)).keys).toBeUndefined();
  });

  test("forgetting the last verified key leaves an empty list", async () => {
    await writer.remember(await writer.lookup(url), original);
    await writer.forget(url, original);
    expect((await reader.lookup(url)).keys).toEqual([]);
  });

  test("a late read cannot restore a key that we knew and then lost", async () => {
    const before = await writer.lookup(url);
    await writer.remember(before, original);
    const read = await reader.lookup(url);
    await writer.forget(url, original);
    expect(await reader.remember(read, original)).toBe(false);
    expect((await reader.lookup(url)).keys).toEqual([]);
  });

  test("a late read cannot restore a key added and removed during verification", async () => {
    const read = await reader.lookup(url);
    const before = await writer.lookup(url);
    await writer.remember(before, original);
    await writer.forget(url, original);
    expect(await reader.remember(read, original)).toBe(false);
    expect((await reader.lookup(url)).keys).toEqual([]);
  });

  test("forgetting one key lets a read of a different key finish", async () => {
    await writer.remember(await writer.lookup(url), original);
    const read = await reader.lookup(url);
    await writer.forget(url, original);
    expect(await reader.remember(read, replacement)).toBe(true);
    expect((await reader.lookup(url)).keys).toEqual([replacement]);
  });

  test("two readers reporting the same missing key count as one removal", async () => {
    await writer.remember(await writer.lookup(url), original);
    const first = await writer.lookup(url);
    const second = await reader.lookup(url);
    await writer.forget(first, original);
    await reader.forget(second, original);
    expect(await reader.remember(second, replacement)).toBe(true);
  });

  test("we can account for more than one removal", async () => {
    await writer.remember(await writer.lookup(url), original);
    await writer.remember(await writer.lookup(url), "other");
    const read = await reader.lookup(url);
    await writer.forget(url, original);
    await writer.forget(url, "other");
    expect(await reader.remember(read, replacement)).toBe(true);
  });

  test("the replacement itself can disappear during a recheck", async () => {
    const first = await reader.lookup(url);
    await writer.forget(url, replacement);
    expect(await reader.remember(first, replacement)).toBe(false);

    const retry = await reader.lookup(url);
    await writer.remember(await writer.lookup(url), replacement);
    await writer.forget(url, replacement);
    expect(await reader.remember(retry, replacement)).toBe(false);
  });

  test("a late miss leaves the new key and other URLs alone", async () => {
    const otherUrl = "graffiti:other";
    const first = await reader.lookup(url);
    const other = await reader.lookup(otherUrl);
    await reader.remember(first, original);
    await reader.remember(first, replacement);
    await writer.forget(url, original);
    await reader.remember(other, original);
    expect((await reader.lookup(url)).keys).toEqual([replacement]);
    expect((await reader.lookup(otherUrl)).keys).toEqual([original]);
  });

  test("verifying the same key again does not reorder storage keys", async () => {
    const read = await reader.lookup(url);
    await reader.remember(read, original);
    await reader.remember(read, replacement);
    await reader.remember(read, original);
    expect((await reader.lookup(url)).keys).toEqual([replacement, original]);
  });
});
