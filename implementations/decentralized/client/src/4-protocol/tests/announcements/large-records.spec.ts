import { mockBucketDownloads, testCacheLimit as cutoff } from "./bucket-fixture.js";
import { afterEach, expect, test, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorNotFound,
} from "@graffiti-garden/api";
import { mockCacheStorage } from "./cache/mock-cache-storage.js";
import {
  actor,
  bucketEndpoint,
  channel,
  collectDiscovery,
  inboxPayload,
  inboxStream,
  mockSession,
  serveMessages,
  ValidationGraffiti,
} from "./discovery-fixture.js";

const large = { maxSize: Infinity };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function setup(size = cutoff + 1) {
  const caches = mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const encode = (length: number) =>
    graffiti.prepareForStorage<{}>(
      {
        channels: [channel, "elsewhere"],
        value: { data: new Blob([new Uint8Array(length)]) },
      },
      actor,
    );
  // Measure the framing and attestations so the limit is on the entire record.
  const sample = await encode(64000);
  const { object, objectBytes } = await encode(
    64000 + size - sample.objectBytes.length,
  );
  expect(objectBytes.length).toBe(size);
  const message = {
    messageId: "file",
    payload: inboxPayload(object, { storageBucketKey: "file", size }),
    pinnedByMe: false,
  };
  const hint = { messageId: "removed", payload: inboxPayload(object) };
  serveMessages(graffiti, [message]);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(objectBytes);
  return { caches, graffiti, object, objectBytes, message, hint, read };
}

test.each([cutoff, cutoff + 1])(
  "a %i-byte record reuses its verified reference across reloads",
  async (size) => {
    const { caches, graffiti, object, objectBytes, read } = await setup(size);
    const visible = { ...object, channels: [] };
    expect(await graffiti.get(object.url, {})).toEqual(visible);
    const [stored] = await caches("verified-readers").values();
    expect(stored).toBe(true);
    expect(read.mock.calls[0][2]?.cache).not.toBe("default");

    const reopened = new ValidationGraffiti();
    serveMessages(reopened, []);
    const download = mockBucketDownloads(reopened.buckets).mockResolvedValue(
      objectBytes,
    );
    expect(await reopened.get(object.url, {})).toEqual(visible);
    expect(reopened.inboxes.query).not.toHaveBeenCalled();
    if (size > cutoff) {
      expect(download).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "file", {
        maxBytes: size,
        cache: "default",
      });
    } else expect(download).not.toHaveBeenCalled();
  },
);

test("a cached lookup uses just the current verified key even after inbox history expires", async () => {
  const { graffiti, message, object, objectBytes, read } = await setup();
  mockSession(graffiti);
  const options = { ...large, session: { actor } };
  const initial = await collectDiscovery(graffiti.discover([channel], {}, options));
  const other = {
    messageId: "replacement",
    payload: inboxPayload(object, {
      storageBucketKey: "other",
      size: objectBytes.length,
    }),
  };
  // The rotation has finished. The inbox can still deliver an old
  // announcement alongside the new one, but only the new key is live.
  read.mockImplementation(async (_, key) => {
    if (key === "other") return objectBytes;
    throw new GraffitiErrorNotFound();
  });
  graffiti.inboxes.query.mockReturnValueOnce(
    inboxStream([{ ...message, messageId: "duplicate" }, other]),
  );
  const moved = await collectDiscovery(
    graffiti.continueDiscover(initial.cursor, options),
  );
  expect(moved.entries).toEqual([{ object }]);

  graffiti.inboxes.query.mockClear().mockImplementation(() => inboxStream([]));
  read.mockClear();
  const has = vi.spyOn(graffiti.buckets, "has");
  expect(await graffiti.get(object.url, {}, options)).toEqual(object);
  expect(graffiti.inboxes.query).not.toHaveBeenCalled();
  expect(has).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "other", {
    maxBytes: objectBytes.length,
    cache: "default",
  });
});

test("a delayed download cannot restore a deleted post to the cache", async () => {
  const { graffiti, object, objectBytes, read } = await setup();
  await graffiti.get(object.url, {});
  const started = Promise.withResolvers<void>();
  const download = Promise.withResolvers<Uint8Array>();
  read.mockImplementationOnce(async () => {
    started.resolve();
    return download.promise;
  });
  const cached = graffiti.get(object.url, {});
  await started.promise;

  read.mockRejectedValue(new GraffitiErrorNotFound());
  await expect(graffiti.get(object.url, {}, { refresh: true })).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  download.resolve(objectBytes);
  // The overlapping read may already have its result. Subsequent reads
  // must respect the deletion without downloading the stale bytes again.
  await cached.catch((error) => expect(error).toBeInstanceOf(GraffitiErrorNotFound));
  read.mockClear();
  await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(read).not.toHaveBeenCalled();
});

test.each([false, true])(
  "a delayed download cannot undo a key rotation (refresh: %s)",
  async (refresh) => {
    const { graffiti, object, objectBytes, read, hint } = await setup();
    const first = await collectDiscovery(graffiti.discover([channel], {}, large));
    const started = Promise.withResolvers<void>();
    const download = Promise.withResolvers<Uint8Array>();
    read.mockImplementationOnce(async () => {
      started.resolve();
      return download.promise;
    });
    const loading = graffiti.get(object.url, {}, { refresh });
    await started.promise;

    const replacement = {
      messageId: "moved",
      payload: inboxPayload(object, {
        storageBucketKey: "new",
        size: objectBytes.length,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    const moved = await collectDiscovery(
      graffiti.continueDiscover(first.cursor, large),
    );
    expect(moved.entries).toHaveLength(1);
    download.resolve(objectBytes);
    await expect(loading).resolves.toMatchObject({ url: object.url });

    // The old key is withdrawn after the overlap. The replacement is still live.
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockImplementation(async (_, key) => key === "new");
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint]));
    const next = await collectDiscovery(graffiti.continueDiscover(moved.cursor, large));
    expect(next.entries).toEqual([]);
    expect(has).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "new");
  },
);

test("a confirmed miss on a cacheable read retires the key without a second read", async () => {
  const { graffiti, object, read } = await setup();
  await graffiti.get(object.url, {});
  read.mockClear().mockRejectedValue(new GraffitiErrorNotFound());
  await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0][2]?.cache).toBe("default");
});

test("a false deletion hint needs no download of a large value", async () => {
  const { graffiti, hint, read } = await setup();
  const initial = await collectDiscovery(graffiti.discover([channel], {}, large));
  graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint]));
  const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
  read.mockClear();
  const next = await collectDiscovery(graffiti.continueDiscover(initial.cursor, large));
  expect(next.entries).toEqual([]);
  expect(has).toHaveBeenCalledWith(bucketEndpoint, "file");
  expect(read).not.toHaveBeenCalled();
});

test("a replay checks the bucket bytes against the URL, and refresh checks availability", async () => {
  const { graffiti, object, objectBytes, read } = await setup();
  await graffiti.get(object.url, {});
  read.mockResolvedValue(Uint8Array.of(1));
  await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  read.mockImplementation(async (_, __, options) => {
    if (options?.cache === "default") return objectBytes;
    throw new GraffitiErrorNotFound();
  });
  await expect(graffiti.get(object.url, {}, { refresh: true })).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(read.mock.calls.at(-1)?.[2]?.cache).not.toBe("default");
  // A stale browser response cannot revive a confirmed deletion.
  await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
});

test.each(["available", "evicted", "replaced"])(
  "a deleted record's cached bytes are %s when discovery resumes",
  async (status) => {
    const { graffiti, object, objectBytes, hint, read } = await setup();
    const initial = await collectDiscovery(graffiti.discover([channel], {}, large));
    const visible = { ...object, channels: [channel] };
    expect(initial.entries).toEqual([{ object: visible }]);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint]));
    read.mockImplementation(async (_, __, options) => {
      if (options?.cache === "default") {
        if (status === "available") return objectBytes;
        if (status === "replaced") return Uint8Array.of(1);
      }
      throw new GraffitiErrorNotFound();
    });
    const resumed = collectDiscovery(graffiti.continueDiscover(initial.cursor, large));
    if (status === "available") {
      expect((await resumed).entries).toEqual([{ object: visible, tombstone: true }]);
    } else {
      await expect(resumed).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    }
    // A restart has no earlier result to retract.
    const rebuilt = await collectDiscovery(graffiti.discover([channel], {}, large));
    expect(rebuilt.entries).toEqual([]);
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  },
);

test("a deletion can retract a large object delivered earlier in the same scan", async () => {
  const { graffiti, object, objectBytes, message, hint, read } = await setup();
  await collectDiscovery(graffiti.discover([channel], {}, large));
  graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message, hint]));
  vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
  read.mockResolvedValue(objectBytes);
  const { entries } = await collectDiscovery(graffiti.discover([channel], {}, large));
  const visible = { ...object, channels: [channel] };
  expect(entries).toEqual([{ object: visible }, { object: visible, tombstone: true }]);
});

test("independent bucket reads work without caching or request sharing", async () => {
  const { graffiti, object, objectBytes, message, hint, read } = await setup();
  const other = { ...message, messageId: "second" };
  serveMessages(graffiti, [message, other]);
  // This bucket always returns a separate copy of the current value. Even
  // cache: "default" has to go to storage, including after deletion.
  let live = true;
  read.mockImplementation(async () => {
    if (!live) throw new GraffitiErrorNotFound();
    return objectBytes.slice();
  });
  const initial = await collectDiscovery(graffiti.discover([channel], {}, large));
  expect(initial.entries).toEqual([{ object: { ...object, channels: [channel] } }]);
  const [ordinary, refreshed] = await Promise.all([
    graffiti.get(object.url, {}),
    graffiti.get(object.url, {}, { refresh: true }),
  ]);
  expect(ordinary).toEqual({ ...object, channels: [] });
  expect(refreshed).toEqual(ordinary);
  live = false;
  graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint]));
  await expect(
    collectDiscovery(graffiti.continueDiscover(initial.cursor, large)),
  ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
});

test("eviction alone does not expire discovery on a false hint or an outage", async () => {
  const { graffiti, objectBytes, hint, read } = await setup();
  const initial = await collectDiscovery(graffiti.discover([channel], {}, large));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint]));
  read.mockRejectedValue(new TypeError("Offline"));
  const waiting = await collectDiscovery(
    graffiti.continueDiscover(initial.cursor, large),
  );
  expect(waiting.entries).toMatchObject([{ error: expect.any(Error) }]);

  clock.mockReturnValue(Date.now() + 1000);
  read.mockResolvedValue(objectBytes);
  const live = await collectDiscovery(graffiti.continueDiscover(waiting.cursor, large));
  expect(live.entries).toEqual([]);
});
