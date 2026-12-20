import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mockCacheStorage } from "./mock-cache-storage.js";
import { ObjectMessages } from "../../../src/announcements/object-messages.js";

const url = "graffiti:object";
const endpoint = "https://example.test/inbox";
const guest = { reader: null, endpoint, messageId: "guest" };
const author = { reader: "did:example:author", endpoint, messageId: "personal" };

afterEach(() => vi.unstubAllGlobals());

test("an interrupted write for another reader leaves the first message intact", async () => {
  const stores = mockCacheStorage();
  const history = new ObjectMessages();
  await history.remember(url, guest);
  stores("reader-announcements").put.mockRejectedValueOnce(new Error("Interrupted"));
  await expect(history.remember(url, author)).rejects.toThrow("Interrupted");

  const reloaded = new ObjectMessages();
  expect(await reloaded.lookup(url)).toEqual([guest]);
  await reloaded.remember(url, author);
  expect(await history.lookup(url)).toEqual(expect.arrayContaining([guest, author]));
});

describe.each(["cache", "memory"])("Object messages (%s)", (storage) => {
  beforeEach(() => {
    if (storage === "cache") mockCacheStorage();
    else vi.stubGlobal("caches", undefined);
  });

  test("a missing URL is distinct from a URL seen only by another reader", async () => {
    const history = new ObjectMessages();
    await history.remember(url, guest);
    expect(await history.lookup("graffiti:other")).toBeUndefined();
    const messages = await history.lookup(url);
    expect(messages).toEqual([guest]);
    messages![0].messageId = "mutated";
    expect(await history.lookup(url)).toEqual([guest]);
  });

  test("concurrent readers keep their own original message despite resends", async () => {
    const first = new ObjectMessages();
    const second = storage === "memory" ? first : new ObjectMessages();
    await Promise.all([first.remember(url, guest), second.remember(url, author)]);
    await Promise.all([
      first.remember(url, { ...author, messageId: "another" }),
      second.remember(url, { ...guest, endpoint: "https://other.test" }),
    ]);
    const messages = await first.lookup(url);
    expect(messages).toHaveLength(2);
    expect(messages).toEqual(expect.arrayContaining([guest, author]));
  });
});
