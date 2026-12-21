import { mockBucketDownloads } from "./bucket-fixture.js";
import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import {
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
} from "@graffiti-garden/api";
import { GraffitiErrorUnauthorized } from "../../../1-services/index.js";
import { ChannelAttestations } from "../../../2-primitives/src/index.js";
import { encodingMethods } from "../../src/methods.js";
import { MAX_STORAGE_OVERHEAD } from "../../../3-encodings/index.js";
import { afterEach, expect, test, vi } from "vitest";
import { mockCacheStorage } from "./cache/mock-cache-storage.js";
import {
  ValidationGraffiti,
  actor,
  bucketEndpoint,
  channel,
  collectDiscovery,
  inboxEndpoint,
  inboxPayload,
  mockSession,
  serveMessages,
  inboxStream,
} from "./discovery-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function referenceOnlyInbox(size?: number) {
  const graffiti = new ValidationGraffiti();
  const { object, bytes } = await graffiti.announcement("key");
  const message = {
    messageId: "key",
    pinnedByMe: false,
    payload: graffiti.inboxPayloadEncoder.encode(encodingMethods.inboxPayload, {
      objectUrl: object.url,
      storageReference: { key: "key", size: size ?? bytes.byteLength },
    }),
  };
  serveMessages(graffiti, [message]);
  const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(bytes);
  return { graffiti, object, bytes, read };
}

test("uses the payload URL and verified bucket value even when the inbox indexes a different object", async () => {
  mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("original");
  // An inbox may return extra index fields. Only the announced reference authenticates a value.
  const stale = {
    ...message,
    index: {
      ...object,
      url: "https://example.test/other",
      value: { text: "stale" },
    },
  };
  const second = { ...stale, messageId: "second-announcement" };
  serveMessages(graffiti, [stale, second]);
  const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(bytes);
  const schema = {
    properties: { value: { properties: { text: { const: "original" } } } },
  } as const;
  const discover = () => collectDiscovery(graffiti.discover<{}>([channel], schema));
  expect((await discover()).entries).toEqual([{ object }]);
  read.mockClear();

  // A change to the discarded index value does not invalidate the cached reference.
  stale.index.value = { text: "another stale value" };
  graffiti.inboxes.query.mockReturnValueOnce(inboxStream([stale]));
  expect((await discover()).entries).toEqual([{ object }]);
  await expect(graffiti.get<{}>(object.url, {})).resolves.toEqual({
    ...object,
    channels: [],
  });
  expect(read).not.toHaveBeenCalled();
});

test("get searches the current inboxes by URL and can reuse the verified bucket bytes", async () => {
  mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("shared");
  const viewer = { actor: "did:web:bob.test" };
  mockSession(graffiti);
  const session = graffiti.sessions.resolveSession(viewer);
  const shared = "https://example.test/shared";
  session.sharedInboxes.push({ ...session.personalInbox, serviceEndpoint: shared });
  serveMessages(graffiti, []);
  graffiti.inboxes.query.mockImplementation((endpoint) =>
    inboxStream(endpoint === shared ? [message] : []),
  );
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const { entries } = await collectDiscovery(graffiti.discover([channel], {}, viewer));
  expect(entries).toEqual([{ object }]);

  graffiti.inboxes.query.mockClear();
  read.mockClear();
  const visible = { ...object, channels: [] };
  await expect(graffiti.get(object.url, {}, viewer)).resolves.toEqual(visible);
  await expect(
    graffiti.get(object.url, {}, { session: viewer, refresh: false }),
  ).resolves.toEqual(visible);
  expect(graffiti.inboxes.query).toHaveBeenCalledWith(
    shared,
    { url: object.url, schema: {} },
    { token: session.personalInbox.token, refresh: false },
  );
  expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(graffiti.inboxes.pin).not.toHaveBeenCalled();

  graffiti.inboxes.query.mockClear();
  // An explicit refresh still contacts the services, even after discovery.
  // An unavailable personal inbox must not hide a reachable shared copy.
  graffiti.inboxes.query.mockImplementation(async function* (endpoint) {
    if (endpoint === inboxEndpoint) throw new TypeError("Personal inbox offline");
    yield message;
    return { cursor: "end" };
  });
  await expect(
    graffiti.get(object.url, {}, { session: viewer, refresh: true }),
  ).resolves.toEqual(visible);
  expect(graffiti.inboxes.query).toHaveBeenCalledWith(
    shared,
    { url: object.url, schema: {} },
    { token: session.personalInbox.token, refresh: true },
  );
  expect(read).toHaveBeenCalledOnce();

  // A saved message cannot grant access once the inbox leaves the session.
  session.sharedInboxes.length = 0;
  graffiti.inboxes.query.mockImplementation(() => inboxStream([]));
  await expect(graffiti.get(object.url, {}, viewer)).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
});

test("the public API keeps the reader of a cached get when the caller mutates its session", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("post");
  mockSession(graffiti);
  serveMessages(graffiti, [message]);
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const viewer = { actor: "did:web:bob.test" };
  const client = new GraffitiRuntimeTypes(graffiti);
  await client.get(object.url, {}, viewer);

  const pending = client.get(object.url, {}, viewer);
  viewer.actor = actor;
  await expect(pending).resolves.toEqual({ ...object, channels: [] });
});

test("get tries the next inbox on failure and preserves the error if none can answer", async () => {
  const shared = "https://example.test/shared";
  const graffiti = new ValidationGraffiti([inboxEndpoint, shared]);
  const { object, message, bytes } = await graffiti.announcement("fallback");
  serveMessages(graffiti, []);
  const failure = new Error("Inbox offline");
  graffiti.inboxes.query.mockImplementation(async function* (endpoint) {
    if (endpoint === inboxEndpoint) throw failure;
    yield message;
    return { cursor: "end" };
  });
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  await expect(graffiti.get(object.url, {})).resolves.toEqual({
    ...object,
    channels: [],
  });

  graffiti.inboxes.query.mockImplementation((endpoint) => {
    throw endpoint === inboxEndpoint ? failure : new Error("Second inbox offline");
  });
  await expect(graffiti.get(object.url, {}, { refresh: true })).rejects.toBe(failure);
});

// One verified copy is enough for get. A second page could hold another
// storage key, so delete has to wait until it can check the whole inbox.
test.each(["get", "delete"])("%s when the next inbox page fails", async (operation) => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("first");
  mockSession(graffiti);
  serveMessages(graffiti, []);
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();

  const nextPage = Promise.withResolvers<void>();
  const failure = new TypeError("Next inbox page unavailable");
  graffiti.inboxes.query.mockImplementation(async function* () {
    yield message;
    await nextPage.promise;
    throw failure;
  });

  const result =
    operation === "get"
      ? graffiti.get(object.url, {}, { actor })
      : graffiti.delete(object.url, { actor });
  try {
    // Fail the next page only after the first result has verified.
    await vi.waitFor(async () => {
      const known = await graffiti.objectStorageKeys.lookup(object.url);
      expect(known.keys?.[0]).toBe("first");
    });
  } finally {
    nextPage.resolve();
  }
  if (operation === "get") await expect(result).resolves.toEqual(object);
  else await expect(result).rejects.toBe(failure);
  expect(remove).not.toHaveBeenCalled();
});

test("an available shared copy cannot hide a revoked session on refresh", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("public");
  const forget = mockSession(graffiti);
  const session = graffiti.sessions.resolveSession({ actor });
  session.sharedInboxes.push({
    ...session.personalInbox,
    serviceEndpoint: "https://example.test/shared",
  });
  serveMessages(graffiti, [message]);
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const expired = new GraffitiErrorUnauthorized("Expired token");
  graffiti.inboxes.query.mockImplementationOnce(() => {
    throw expired;
  });

  await expect(
    graffiti.get(object.url, {}, { session: { actor }, refresh: true }),
  ).rejects.toBe(expired);
  expect(forget).toHaveBeenCalledWith(actor);
  expect(graffiti.inboxes.query).toHaveBeenCalledOnce();
});

test("get can find a replacement in a later inbox without using tombstone history", async () => {
  const endpoints = Array.from({ length: 4 }, (_, i) => `${inboxEndpoint}/${i}`);
  const graffiti = new ValidationGraffiti(endpoints);
  const { object, message, bytes } = await graffiti.announcement("repeated");
  const copies = Array.from({ length: 12 }, (_, i) => ({
    ...message,
    messageId: String(i),
  }));
  serveMessages(graffiti, []);
  graffiti.inboxes.query.mockImplementation((endpoint) =>
    inboxStream(endpoint === endpoints.at(-1) ? copies : []),
  );
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const { entries } = await collectDiscovery(graffiti.discover([channel], {}));
  expect(entries).toEqual([{ object }]);

  const replacement = {
    messageId: "moved",
    payload: inboxPayload(object, { key: "new", size: bytes.length }),
  };
  graffiti.inboxes.query.mockImplementation((endpoint) =>
    inboxStream(endpoint === endpoints.at(-1) ? [replacement] : []),
  );
  const read = vi.spyOn(graffiti.buckets, "get").mockImplementation(async (_, key) => {
    if (key === "new") return bytes;
    throw new GraffitiErrorNotFound();
  });
  await expect(graffiti.get(object.url, {})).resolves.toEqual({
    ...object,
    channels: [],
  });
  expect(read).toHaveBeenCalledWith(bucketEndpoint, "new", expect.anything());
  expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();
});

test("URL and channel queries each reveal only their own channels, including on cache hits", async () => {
  mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("key", undefined, [
    "garden",
    "party",
  ]);
  // This inbox includes both genuine channel names in every answer.
  serveMessages(graffiti, [message]);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const mentionsParty = {
    properties: { channels: { contains: { const: "party" } } },
  } as const;

  expect((await graffiti.get(object.url, {})).channels).toEqual([]);
  for (const name of ["garden", "party"]) {
    const { entries } = await collectDiscovery(graffiti.discover([name], {}));
    expect(entries).toEqual([{ object: { ...object, channels: [name] } }]);
  }
  // Both queries can reuse the same inbox history. The schema still applies
  // to the channels visible in this query, even on a cache hit.
  graffiti.inboxes.query.mockClear();
  const cached = graffiti.discover(["garden"], mentionsParty, { refresh: false });
  expect((await collectDiscovery(cached)).entries).toEqual([]);
  expect(graffiti.inboxes.query).toHaveBeenCalledExactlyOnceWith(
    inboxEndpoint,
    { channels: ["garden"], schema: {} },
    { refresh: false },
  );
  await expect(graffiti.get(object.url, mentionsParty)).rejects.toBeInstanceOf(
    GraffitiErrorSchemaMismatch,
  );
  expect((await graffiti.get(object.url, {})).channels).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);

  expect((await graffiti.get(object.url, {}, { refresh: true })).channels).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});

test.each([false, true])(
  "a complete author copy streams before the other inbox finishes (cached: %s)",
  async (cached) => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("post", "object", [
      "garden",
      "party",
    ]);
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const session = graffiti.sessions.resolveSession({ actor });
    session.sharedInboxes.push({
      ...session.personalInbox,
      serviceEndpoint: "https://example.test/shared",
    });
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    if (cached) await graffiti.get(object.url, {}, { actor });
    // The inbox service deduplicates requests across get and discovery.
    graffiti.inboxes.pin.mockClear();

    const release = Promise.withResolvers<void>();
    graffiti.inboxes.query.mockImplementation(async function* (endpoint) {
      if (endpoint === inboxEndpoint) yield message;
      else await release.promise;
      return { cursor: "end" };
    });
    const stream = graffiti.discover(["garden"], {}, { actor });
    const onFirst = vi.fn();
    const first = stream.next().then(onFirst);
    try {
      await vi.waitFor(() =>
        expect(onFirst).toHaveBeenCalledWith({
          value: { object },
          done: false,
        }),
      );
      await stream.return({ cursor: "" });
    } finally {
      release.resolve();
      await first;
    }
    expect(read).toHaveBeenCalledOnce();
    expect(graffiti.inboxes.pin).toHaveBeenCalledOnce();
  },
);

test.each(["shared first", "personal first", "shared only", "complete shared only"])(
  "author discovery requires a complete copy (%s)",
  async (order) => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("key", undefined, [
      "garden",
      "party",
    ]);
    const masked = {
      ...message,
      payload: inboxPayload(
        { ...object, channels: [] },
        {
          key: "key",
          size: bytes.byteLength,
        },
      ),
    };
    serveMessages(graffiti, []);
    mockSession(graffiti);
    const session = graffiti.sessions.resolveSession({ actor });
    session.sharedInboxes.push({
      ...session.personalInbox,
      serviceEndpoint: "https://example.test/shared",
    });
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const faster = Promise.withResolvers<void>();
    graffiti.inboxes.query.mockImplementation(async function* (endpoint) {
      const personal = endpoint === inboxEndpoint;
      if (personal && order.endsWith("only")) return { cursor: "empty" };
      if (!order.endsWith("only") && personal !== (order === "personal first"))
        await faster.promise;
      yield personal || order === "complete shared only" ? message : masked;
      faster.resolve();
      return { cursor: "end" };
    });
    const schema = {
      allOf: [{ properties: { value: { required: ["text"] } } }],
    } as const;
    const result = await collectDiscovery(
      graffiti.discover<{}>(["garden"], schema, { actor }),
    );
    expect(result.entries).toEqual(order.endsWith("only") ? [] : [{ object }]);
    if (order.endsWith("only")) {
      await expect(graffiti.get(object.url, {}, { actor })).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      expect(graffiti.buckets.get).not.toHaveBeenCalled();
    }
  },
);

test("a private announcement containing the author's full copy still respects each reader's visibility", async () => {
  const graffiti = new ValidationGraffiti();
  const bob = { actor: "did:web:bob.test" };
  const allowed = [bob.actor, "did:web:carol.test"];
  const { object, recordBytes, allowedTickets } = await graffiti.prepareForStorage<{}>(
    { value: {}, channels: ["garden", "party"], allowed },
    actor,
  );
  const payload = graffiti.inboxPayloadEncoder.encode(encodingMethods.inboxPayload, {
    objectUrl: object.url,
    storageReference: { key: "key", size: recordBytes.byteLength },
    channels: object.channels,
    allowed: allowed.map((actor, i) => ({ actor, ticket: allowedTickets![i] })),
  });
  serveMessages(graffiti, [{ messageId: "full-copy", payload, pinnedByMe: false }]);
  mockSession(graffiti);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(recordBytes);

  expect(await graffiti.get(object.url, {}, { actor })).toEqual(object);
  const { entries } = await collectDiscovery(graffiti.discover(["garden"], {}, bob));
  expect(entries).toEqual([
    { object: { ...object, allowed: [bob.actor], channels: ["garden"] } },
  ]);
  read.mockClear();
  expect(await graffiti.get(object.url, {}, bob)).toEqual({
    ...object,
    allowed: [bob.actor],
    channels: [],
  });
  expect(read).not.toHaveBeenCalled();
  graffiti.inboxes.pin.mockClear();
  for (const session of [null, { actor: "did:web:stranger.test" }]) {
    await expect(
      graffiti.get(object.url, {}, { session, refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(
      (await collectDiscovery(graffiti.discover(["garden"], {}, session))).entries,
    ).toEqual([]);
    await expect(graffiti.get(object.url, {}, session)).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  }
  expect(graffiti.inboxes.pin).not.toHaveBeenCalled();
});

test("discovers an object from its URL and bounded storage reference alone", async () => {
  const { graffiti, object, bytes, read } = await referenceOnlyInbox();
  const { entries } = await collectDiscovery(graffiti.discover<{}>([channel], {}));
  expect(entries).toEqual([{ object }]);
  expect(read).toHaveBeenCalledWith(
    bucketEndpoint,
    "key",
    expect.objectContaining({ maxBytes: bytes.byteLength }),
  );
  expect((await graffiti.get<{}>(object.url, {})).value).toEqual(object.value);
  expect(read).toHaveBeenCalledTimes(1);

  // Even if the inbox returns an unrelated reference, the verified value
  // must satisfy the query, including on a cache hit.
  const schema = { properties: { value: { required: ["missing"] } } } as const;
  const mismatch = await collectDiscovery(graffiti.discover<{}>([channel], schema));
  expect(mismatch.entries).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});

test("a small read skips a large record without losing it for a fresh query", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, recordBytes } = await graffiti.prepareForStorage<{}>(
    { value: { data: new Blob([new Uint8Array(128 * 1024)]) }, channels: [channel] },
    actor,
  );
  serveMessages(graffiti, [
    {
      messageId: "large",
      pinnedByMe: false,
      payload: inboxPayload(object, {
        key: "large",
        size: recordBytes.byteLength,
      }),
    },
  ]);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(recordBytes);
  const small = await collectDiscovery(graffiti.discover([channel], {}));
  expect(small.entries).toEqual([]);
  const maxSize = recordBytes.byteLength - MAX_STORAGE_OVERHEAD - 1;
  await expect(graffiti.get(object.url, {}, { maxSize })).rejects.toThrow(
    GraffitiErrorNotFound,
  );
  const resumed = graffiti.continueDiscover(small.cursor, { maxSize: Infinity });
  expect((await collectDiscovery(resumed)).entries).toEqual([]);
  expect(read).not.toHaveBeenCalled();

  const larger = graffiti.discover(
    [channel],
    {},
    {
      maxSize: await graffiti.sizeOf(object),
      refresh: false,
    },
  );
  expect((await collectDiscovery(larger)).entries).toEqual([{ object }]);
  expect(read).toHaveBeenCalledOnce();
  // A cache hit must not reveal an oversized object through a schema error.
  const mismatch = { properties: { value: { required: ["missing"] } } } as const;
  await expect(graffiti.get(object.url, mismatch, { maxSize })).rejects.toThrow(
    GraffitiErrorNotFound,
  );
  expect(read).toHaveBeenCalledOnce();
  // A larger read can reuse the location but may need the bucket to supply the bytes.
  expect((await graffiti.get(object.url, {})).value).toEqual(object.value);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith(bucketEndpoint, "large", {
    maxBytes: recordBytes.byteLength,
    refresh: false,
  });
});

test("accepts channel matches in a different order with duplicates removed", async () => {
  const graffiti = new ValidationGraffiti();
  const attested = ["alpha", "beta"];
  const { object, message, bytes } = await graffiti.announcement(
    "key",
    undefined,
    attested,
  );
  const claimed = { ...object, channels: ["beta", "alpha", "beta"] };
  message.payload = inboxPayload(claimed, {
    key: "key",
    size: bytes.byteLength,
  });
  serveMessages(graffiti, [message]);
  mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(bytes);
  vi.spyOn(ChannelAttestations.prototype, "match").mockImplementation(
    async (_mask, _actor, candidates) => ({
      channels: attested.filter((channel) => candidates.includes(channel)),
      complete: attested.every((channel) => candidates.includes(channel)),
    }),
  );

  const { entries } = await collectDiscovery(
    graffiti.discover(["beta", "absent", "alpha"], {}),
  );
  expect(entries).toHaveLength(1);
  const [entry] = entries;
  if (entry.error) throw entry.error;
  // Order is up to the primitive. The reader must see exactly the matching set.
  const sorted = { ...entry.object, channels: entry.object.channels.toSorted() };
  expect({ ...entry, object: sorted }).toEqual({
    object: { ...claimed, channels: attested },
  });

  // The author sees the same set when opening a URL, including on a cache hit.
  mockSession(graffiti);
  const schema = { properties: { channels: { maxItems: 2 } } } as const;
  for (const refresh of [true, false]) {
    const copy = await graffiti.get(object.url, schema, {
      session: { actor },
      refresh,
    });
    expect(copy.channels.toSorted()).toEqual(attested);
  }
});

test("rejects a bucket response larger than the size in the reference", async () => {
  const { graffiti, read } = await referenceOnlyInbox(1);
  const { entries } = await collectDiscovery(graffiti.discover<{}>([channel], {}));
  expect(read).toHaveBeenCalledWith(
    bucketEndpoint,
    "key",
    expect.objectContaining({ maxBytes: 1 }),
  );
  expect(entries).toEqual([
    {
      error: expect.objectContaining({
        cause: expect.objectContaining({ name: "GraffitiErrorTooLarge" }),
      }),
      origin: inboxEndpoint,
    },
  ]);
});

test("checks requested channels against the bucket on first discovery and on cache hits", async () => {
  mockCacheStorage();
  const { graffiti, object, read } = await referenceOnlyInbox();
  // This inbox returns the same reference for every query, with no routing tags or channel names.
  const discover = async (channels: string[]) =>
    (await collectDiscovery(graffiti.discover<{}>(channels, {}))).entries;
  // A sender can index a reference under a channel the author never attested.
  expect(await discover(["unrelated"])).toEqual([]);
  expect(await discover(["unrelated", channel])).toEqual([{ object }]);
  expect(await discover(["unrelated"])).toEqual([]);
  expect(read).toHaveBeenCalledTimes(1);
});

test.each(["get", "delete"])(
  "%s ignores other URLs before reading their buckets",
  async (action) => {
    const graffiti = new ValidationGraffiti();
    const wanted = await graffiti.announcement("wanted");
    const unrelated = await graffiti.announcement("unrelated");
    serveMessages(graffiti, [unrelated.message, wanted.message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockImplementation(
      async (_, key) => {
        if (key !== "wanted") throw new Error("Unrelated bucket offline");
        return wanted.bytes;
      },
    );
    vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    const result =
      action === "get"
        ? await graffiti.get(wanted.object.url, {}, { actor })
        : await graffiti.delete(wanted.object.url, { actor });
    expect(result).toEqual(wanted.object);
    const keys = read.mock.calls.map(([, key]) => key);
    expect(new Set(keys)).toEqual(new Set(["wanted"]));
  },
);

test.each([true, false])(
  "the author's schema sees only the complete copy (partial first: %s)",
  async (partialFirst) => {
    const graffiti = new ValidationGraffiti();
    const { object, bytes, message } = await graffiti.announcement("whole", "object", [
      "garden",
      "party",
    ]);
    const partial = {
      ...message,
      messageId: "partial",
      payload: inboxPayload(
        { ...object, channels: ["garden"] },
        { key: "whole", size: bytes.byteLength },
        { kind: "object" },
      ),
    };
    mockSession(graffiti);
    serveMessages(graffiti, partialFirst ? [partial, message] : [message, partial]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const onlyOne = { properties: { channels: { maxItems: 1 } } } as const;
    const discover = (schema: typeof onlyOne | {}) =>
      collectDiscovery(graffiti.discover(["garden"], schema, { actor }));
    expect((await discover(onlyOne)).entries).toEqual([
      { error: expect.any(Error), origin: inboxEndpoint },
    ]);
    expect(graffiti.inboxes.pin).toHaveBeenCalledExactlyOnceWith(
      inboxEndpoint,
      "whole",
      "session-token",
    );
    const replay = await discover({});
    expect(replay.entries).toHaveLength(2);
    expect(replay.entries).toContainEqual({ object });
    expect(replay.entries).toContainEqual({
      error: expect.any(Error),
      origin: inboxEndpoint,
    });
    await expect(graffiti.get(object.url, {}, { actor })).resolves.toEqual(object);
    await expect(
      graffiti.get(object.url, {}, { session: { actor }, refresh: true }),
    ).resolves.toEqual(object);
  },
);

test("duplicate announcements write the verified location and original message only once", async () => {
  const stores = mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("same");
  const copies = Array.from({ length: 48 }, (_, i) => ({
    ...message,
    messageId: String(i),
  }));
  serveMessages(graffiti, copies);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const index = stores("object-storage-keys");
  const history = stores("reader-announcements");
  const refresh = () => graffiti.get(object.url, {}, { refresh: true });

  await expect(refresh()).resolves.toEqual({ ...object, channels: [] });
  expect(index.put).toHaveBeenCalledOnce();
  expect(history.put).toHaveBeenCalledOnce();
  for (const cache of [index, history]) cache.put.mockClear();
  read.mockClear();
  await refresh();
  expect(read).toHaveBeenCalled();
  for (const cache of [index, history]) expect(cache.put).not.toHaveBeenCalled();

  // Without the index a fresh lookup must rebuild from the inbox.
  index.entries.clear();
  await expect(graffiti.get(object.url, {})).resolves.toEqual({
    ...object,
    channels: [],
  });
  expect(read).toHaveBeenCalled();
});

test.each([false, true])(
  "a URL refresh searches for a complete author copy only once (available: %s)",
  async (hasFullCopy) => {
    const graffiti = new ValidationGraffiti();
    const { object, bytes, message } = await graffiti.announcement("post");
    const payload = inboxPayload(
      { ...object, channels: [] },
      { key: "post", size: bytes.byteLength },
    );
    const copies = Array.from({ length: 12 }, (_, i) => ({
      ...message,
      messageId: `partial-${i}`,
      payload,
    }));
    if (hasFullCopy) copies.push(message);
    mockSession(graffiti);
    serveMessages(graffiti, copies);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await collectDiscovery(graffiti.discover([channel], {}, { actor }));

    const reads = vi.spyOn(graffiti.inboxPayloadEncoder, "decode");
    const result = graffiti.get(object.url, {}, { session: { actor }, refresh: true });
    if (hasFullCopy) await expect(result).resolves.toEqual(object);
    else await expect(result).rejects.toBeInstanceOf(GraffitiErrorNotFound);

    expect(reads.mock.calls.length).toBeLessThanOrEqual(copies.length);
    if (hasFullCopy) {
      await expect(graffiti.get(object.url, {}, { actor })).resolves.toEqual(object);
    }
  },
);

test("an author cannot assemble a personal copy from partial announcements", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, bytes } = await graffiti.announcement("post", undefined, [
    "garden",
    "party",
    "other",
  ]);
  const copies = ["garden", "party"].map((name) => ({
    messageId: name,
    pinnedByMe: false,
    payload: inboxPayload(
      { ...object, channels: [name] },
      {
        key: "post",
        size: bytes.byteLength,
      },
    ),
  }));
  mockSession(graffiti);
  serveMessages(graffiti, copies);
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  // Even if we guessed all the missing names, they must come from the author's copy.
  const result = await collectDiscovery(
    graffiti.discover(object.channels, {}, { actor }),
  );
  expect(result.entries).toEqual(
    copies.map(() => ({ error: expect.any(Error), origin: inboxEndpoint })),
  );
  for (const refresh of [false, true]) {
    await expect(
      graffiti.get(object.url, {}, { session: { actor }, refresh }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  }
  expect(graffiti.inboxes.pin).not.toHaveBeenCalled();

  const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
  const send = vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
  await expect(graffiti.delete(object.url, { actor })).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(remove).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test("a partial copy alone cannot produce a partial author tombstone", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("post");
  message.payload = inboxPayload(
    { ...object, channels: [] },
    {
      key: "post",
      size: bytes.byteLength,
    },
  );
  mockSession(graffiti);
  serveMessages(graffiti, [message]);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const initial = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
  expect(initial.entries).toEqual([
    { error: expect.any(Error), origin: inboxEndpoint },
  ]);
  graffiti.inboxes.query.mockReturnValueOnce(
    inboxStream([
      { messageId: "hint", pinnedByMe: false, payload: inboxPayload(object) },
    ]),
  );
  read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
  const next = await collectDiscovery(
    graffiti.continueDiscover(initial.cursor, { actor }),
  );
  expect(next.entries).toEqual([]);
  expect(graffiti.inboxes.pin).not.toHaveBeenCalled();
});

test("all channels with a single ticket cannot narrow the author's allowed list", async () => {
  const graffiti = new ValidationGraffiti();
  const allowed = [actor, "did:web:second.test"];
  const { object, recordBytes, allowedTickets } = await graffiti.prepareForStorage<{}>(
    { value: {}, channels: [channel], allowed },
    actor,
  );
  const storageReference = { key: "post", size: recordBytes.byteLength };
  const tickets = allowed.map((actor, index) => ({
    actor,
    ticket: allowedTickets![index],
  }));
  mockSession(graffiti);
  serveMessages(graffiti, [
    {
      messageId: "one",
      pinnedByMe: false,
      payload: inboxPayload(object, storageReference, {
        allowed: { ...tickets[0], index: 0 },
      }),
    },
    {
      messageId: "all",
      pinnedByMe: false,
      payload: inboxPayload(object, storageReference, { allowed: tickets }),
    },
  ]);
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(recordBytes);
  const schema = { properties: { allowed: { maxItems: 1 } } } as const;
  const result = await collectDiscovery(
    graffiti.discover([channel], schema, { actor }),
  );
  expect(result.entries).toEqual([{ error: expect.any(Error), origin: inboxEndpoint }]);
  expect(graffiti.inboxes.pin).toHaveBeenCalledExactlyOnceWith(
    inboxEndpoint,
    "all",
    "session-token",
  );
});

test("a recipient's copy sent back to the author cannot block the original", async () => {
  const graffiti = new ValidationGraffiti();
  const recipient = "did:web:bob.test";
  const { object, recordBytes, allowedTickets } = await graffiti.prepareForStorage<{}>(
    { value: {}, channels: [channel], allowed: [recipient] },
    actor,
  );
  const storageReference = { key: "post", size: recordBytes.byteLength };
  const ticket = { actor: recipient, ticket: allowedTickets![0] };
  const forwarded = graffiti.inboxPayloadEncoder.encode(encodingMethods.inboxPayload, {
    objectUrl: object.url,
    storageReference,
    allowed: { ...ticket, index: 0 },
  });
  const original = inboxPayload(object, storageReference, { allowed: [ticket] });
  mockSession(graffiti);
  serveMessages(graffiti, [
    { messageId: "forwarded", payload: forwarded, pinnedByMe: false },
    { messageId: "original", payload: original, pinnedByMe: false },
  ]);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(recordBytes);
  const discover = () => collectDiscovery(graffiti.discover([channel], {}, { actor }));

  expect((await discover()).entries).toEqual([
    { error: expect.any(Error), origin: inboxEndpoint },
    { object },
  ]);
  expect(graffiti.inboxes.pin).toHaveBeenCalledExactlyOnceWith(
    inboxEndpoint,
    "original",
    "session-token",
  );

  // The bucket can reuse the download, but both messages are checked again.
  read.mockClear();
  const replay = await discover();
  expect(replay.entries).toHaveLength(2);
  expect(replay.entries).toContainEqual({ object });
  expect(replay.entries).toContainEqual({
    error: expect.any(Error),
    origin: inboxEndpoint,
  });
  expect(read).not.toHaveBeenCalled();
});

test("a late shared copy cannot narrow the author's view from an earlier poll", async () => {
  mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const { object, bytes, message } = await graffiti.announcement("post", "object", [
    "garden",
    "party",
  ]);
  mockSession(graffiti);
  serveMessages(graffiti, []);
  const session = graffiti.sessions.resolveSession({ actor });
  session.sharedInboxes.push({
    ...session.personalInbox,
    serviceEndpoint: "https://example.test/shared",
  });
  const shared = {
    ...message,
    messageId: "later",
    payload: inboxPayload(
      { ...object, channels: [] },
      { key: "post", size: bytes.byteLength },
      { kind: "object" },
    ),
  };
  graffiti.inboxes.query.mockImplementation((endpoint, query) => {
    const personal = endpoint === inboxEndpoint;
    if (!("cursor" in query)) return inboxStream(personal ? [message] : [], "first");
    if (query.cursor === "first")
      return inboxStream(personal ? [] : [shared], "second");
    return inboxStream([]);
  });
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);

  const single = { properties: { channels: { maxItems: 1 } } } as const;
  const first = await collectDiscovery(
    graffiti.discover(["garden"], single, { actor }),
  );
  expect(first.entries).toEqual([]);
  const next = await collectDiscovery(
    graffiti.continueDiscover(first.cursor, { actor }),
  );
  expect(next.entries).toEqual([]);
  expect(graffiti.inboxes.pin).toHaveBeenCalledExactlyOnceWith(
    inboxEndpoint,
    message.messageId,
    "session-token",
  );

  // Replay the same history with a schema that does match the author's view.
  const fresh = graffiti.discover(
    ["garden"],
    {},
    { session: { actor }, refresh: false },
  );
  expect((await collectDiscovery(fresh)).entries).toEqual([{ object }]);
});
