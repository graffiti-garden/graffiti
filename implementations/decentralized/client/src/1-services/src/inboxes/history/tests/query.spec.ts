import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { afterEach, expect, test, vi } from "vitest";
import type { InboxMessage, Inboxes as InboxService } from "../../../../index.js";
import { readMessages } from "../../../../tests/utils.js";
import { mockCacheStorage } from "../../../../../0-shared/tests/mock-cache-storage.js";
import { Inboxes } from "../../index.js";
import { inboxCacheName } from "../message-store.js";

const endpoint = "https://example.test/inbox";
const filter = { channels: ["garden"], schema: {} };
const message = { messageId: "one", payload: Uint8Array.of(1), pinnedByMe: true };

async function* page(messages: InboxMessage[], cursor: string) {
  yield* messages;
  return { cursor };
}

function setup(getMessage?: InboxService["getMessage"]) {
  const query = vi.fn<InboxService["query"]>();
  const inboxes = new Inboxes({
    query,
    getMessage,
    getAuthorizationEndpoint: vi.fn(),
    send: vi.fn(),
    pin: vi.fn(),
    unpin: vi.fn(),
    export: vi.fn(),
  });
  return { query, inboxes };
}

afterEach(() => vi.unstubAllGlobals());

test("an empty result is reusable and an older cursor can replay later arrivals", async () => {
  const { inboxes, query } = setup();
  query
    .mockReturnValueOnce(page([], "empty"))
    .mockReturnValueOnce(page([message], "new"));
  const options = { token: "alice", refresh: false };
  const initial = await readMessages(inboxes.query(endpoint, filter, options));
  expect(initial.messages).toEqual([]);
  expect(await readMessages(inboxes.query(endpoint, filter, options))).toEqual(initial);
  expect(query).toHaveBeenCalledOnce();

  const live = await readMessages(inboxes.query(endpoint, filter, { token: "alice" }));
  expect(query).toHaveBeenLastCalledWith(
    endpoint,
    { cursor: "empty" },
    { token: "alice" },
  );
  expect(live.messages).toEqual([message]);
  await inboxes.unpin(endpoint, message.messageId, "alice");

  const replay = await readMessages(
    inboxes.query(endpoint, { cursor: initial.cursor }, options),
  );
  expect(replay.messages).toEqual([{ messageId: "one", payload: message.payload }]);
  expect(replay.cursor).toBe(live.cursor);
  expect(query).toHaveBeenCalledTimes(2);
});

test("only the same reader and inbox can recover a message from history", async () => {
  mockCacheStorage(inboxCacheName);
  const { inboxes, query } = setup();
  query.mockReturnValueOnce(page([message], "end"));
  await readMessages(inboxes.query(endpoint, filter, { token: "alice" }));
  const { inboxes: reloaded } = setup();
  const id = message.messageId;
  const alice = { token: "alice" };
  expect(await reloaded.getMessage(endpoint, id, alice)).toEqual({
    messageId: id,
    payload: message.payload,
  });
  expect(await reloaded.getMessage(endpoint, id)).toBeUndefined();
  expect(await reloaded.getMessage(endpoint, id, { token: "bob" })).toBeUndefined();
  expect(await reloaded.getMessage(endpoint + "/other", id, alice)).toBeUndefined();
  expect(await reloaded.getMessage(endpoint, "other", alice)).toBeUndefined();
});

test("a provider can retrieve a message by ID without a prior query", async () => {
  const getMessage = vi.fn<InboxService["getMessage"]>().mockResolvedValue(message);
  const { inboxes, query } = setup(getMessage);
  const options = { token: "alice" };
  expect(await inboxes.getMessage(endpoint, message.messageId, options)).toEqual(message);
  expect(getMessage).toHaveBeenCalledWith(endpoint, message.messageId, options);
  expect(query).not.toHaveBeenCalled();
  await expect(inboxes.getMessage(endpoint, "other", options)).rejects.toThrow(
    "different message ID",
  );
});

test("a cursor cannot replay another token's or endpoint's history", async () => {
  const { inboxes, query } = setup();
  query
    .mockReturnValueOnce(page([], "start"))
    .mockReturnValueOnce(page([message], "end"));
  const { cursor } = await readMessages(
    inboxes.query(endpoint, filter, { token: "alice" }),
  );
  await readMessages(inboxes.query(endpoint, { cursor }, { token: "alice" }));

  for (const [url, token] of [
    [endpoint, "bob"],
    [endpoint, undefined],
    [`${endpoint}/other`, "alice"],
  ] as const) {
    await expect(
      inboxes.query(url, { cursor }, { token, refresh: false }).next(),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  }
  expect(query).toHaveBeenCalledTimes(2);
});

test.each(["invalid JSON", "{}", "past the end"])(
  "expires a malformed history cursor (%s) before contacting the provider",
  async (invalid) => {
    const { inboxes, query } = setup();
    query.mockReturnValueOnce(page([], "start"));
    const initial = await readMessages(inboxes.query(endpoint, filter));
    const cursor =
      invalid === "past the end"
        ? JSON.stringify({ ...JSON.parse(initial.cursor), numSeen: 1 })
        : invalid;
    await expect(inboxes.query(endpoint, { cursor }).next()).rejects.toBeInstanceOf(
      GraffitiErrorCursorExpired,
    );
    expect(query).toHaveBeenCalledOnce();
  },
);

test("writes a batch of message bodies concurrently before yielding them", async () => {
  const caches = mockCacheStorage(inboxCacheName);
  const { inboxes, query } = setup();
  const arrivals = ["one", "two", "three"].map((messageId) => ({
    ...message,
    messageId,
  }));
  query.mockReturnValueOnce(page(arrivals, "end"));
  const { put } = caches("messages");
  const save = put.getMockImplementation()!;
  const writes = Promise.withResolvers<void>();
  put.mockImplementation(async (key, response) => {
    await writes.promise;
    await save(key, response);
  });
  const stream = inboxes.query(endpoint, filter, { token: "alice" });
  const delivered = vi.fn();
  const first = stream.next().then(delivered);
  try {
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(arrivals.length));
    expect(delivered).not.toHaveBeenCalled();
  } finally {
    writes.resolve();
  }
  await first;
  expect(delivered).toHaveBeenCalledWith({ done: false, value: arrivals[0] });
  expect(await Array.fromAsync(stream)).toEqual(arrivals.slice(1));
});
