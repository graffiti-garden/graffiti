import { mockBucketDownloads } from "./bucket-fixture.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  type GraffitiObjectStream,
} from "@graffiti-garden/api";
import { GraffitiErrorUnauthorized } from "../../../1-services/index.js";
import { mockCacheStorage } from "./cache/mock-cache-storage.js";
import {
  inboxPayload,
  ValidationGraffiti,
  serveMessages,
  inboxStream,
  collectDiscovery,
  mockSession,
  inboxEndpoint,
  actor,
  channel,
} from "./discovery-fixture.js";

function pendingReads(cursor: string) {
  return JSON.parse(cursor).pending[inboxEndpoint] ?? [];
}

async function finishDiscovery(stream: GraffitiObjectStream<{}>) {
  while (true) {
    const next = await stream.next();
    if (next.done) return next.value.cursor;
  }
}

describe("Discovery object errors", () => {
  let now: number;
  beforeEach(() => {
    now = Date.now();
    // Keep real async work running; only control retry eligibility.
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test.each(["new", "retried"])(
    "a slow %s announcement does not hold up a later match",
    async (kind) => {
      const graffiti = new ValidationGraffiti();
      const slow = await graffiti.announcement("slow");
      const fast = await graffiti.announcement("fast");
      serveMessages(graffiti, [slow.message, fast.message]);
      const wait = Promise.withResolvers<Uint8Array>();
      const read = mockBucketDownloads(graffiti.buckets).mockImplementation(
        async (_, key) => (key === "slow" ? wait.promise : fast.bytes),
      );
      let stream = graffiti.discover<{}>([channel], {});
      if (kind === "retried") {
        graffiti.inboxes.query.mockReturnValueOnce(inboxStream([slow.message]));
        read.mockRejectedValueOnce(new TypeError("Offline"));
        const cursor = await finishDiscovery(stream);
        now += 1000;
        graffiti.inboxes.query.mockReturnValueOnce(inboxStream([fast.message]));
        stream = graffiti.continueDiscover<{}>(cursor);
      }

      try {
        expect((await stream.next()).value).toEqual({ object: fast.object });
      } finally {
        wait.resolve(slow.bytes);
      }
      const { entries, cursor } = await collectDiscovery(stream);
      expect(entries).toEqual([{ object: slow.object }]);
      expect(pendingReads(cursor)).toEqual([]);
      expect(
        (await collectDiscovery(graffiti.continueDiscover(cursor))).entries,
      ).toEqual([]);
      expect(read).toHaveBeenCalledTimes(kind === "retried" ? 3 : 2);
    },
  );

  test("an interrupted inbox keeps its previous position and pending reads together", async () => {
    const graffiti = new ValidationGraffiti();
    const earlier = await graffiti.announcement("retry");
    serveMessages(graffiti, [earlier.message]);
    mockBucketDownloads(graffiti.buckets)
      .mockRejectedValueOnce(new TypeError("Bucket unavailable"))
      .mockResolvedValue(earlier.bytes);
    const initial = await finishDiscovery(graffiti.discover<{}>([channel], {}));
    now += 1000;

    const failure = new TypeError("Inbox unavailable");
    const blocked = Promise.withResolvers<void>();
    graffiti.inboxes.query.mockImplementationOnce(async function* () {
      await blocked.promise;
      throw failure;
    });
    const stream = graffiti.continueDiscover<{}>(initial);
    try {
      expect((await stream.next()).value).toEqual({ object: earlier.object });
    } finally {
      blocked.resolve();
    }
    const { entries, cursor } = await collectDiscovery(stream);
    expect(entries).toEqual([{ error: failure, origin: inboxEndpoint }]);
    expect(JSON.parse(cursor)).toEqual(JSON.parse(initial));
    const resumed = await collectDiscovery(graffiti.continueDiscover(cursor));
    expect(resumed.entries).toEqual([{ object: earlier.object }]);
    expect(pendingReads(resumed.cursor)).toEqual([]);
  });

  test("delivers a ready message without waiting for the next page", async () => {
    const graffiti = new ValidationGraffiti();
    const first = await graffiti.announcement("first");
    const later = await graffiti.announcement("later");
    serveMessages(graffiti, []);
    const release = Promise.withResolvers<void>();
    graffiti.inboxes.query.mockImplementation(async function* () {
      yield first.message;
      await release.promise;
      yield later.message;
      return { cursor: "end" };
    });
    mockBucketDownloads(graffiti.buckets).mockImplementation(async (_, key) =>
      key === "first" ? first.bytes : later.bytes,
    );
    const stream = graffiti.discover([channel], {});
    try {
      expect((await stream.next()).value).toEqual({ object: first.object });
    } finally {
      release.resolve();
    }
    expect((await stream.next()).value).toEqual({ object: later.object });
    expect((await stream.next()).done).toBe(true);
  });

  test("closing a stream stops an outstanding inbox from starting bucket reads", async () => {
    const slow = "https://slow.test/inbox";
    const graffiti = new ValidationGraffiti([slow, inboxEndpoint]);
    const first = await graffiti.announcement("first");
    const later = await graffiti.announcement("later");
    serveMessages(graffiti, []);
    const release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    graffiti.inboxes.query.mockImplementation(async function* (endpoint) {
      if (endpoint === slow) {
        try {
          await release.promise;
          yield later.message;
        } finally {
          closed.resolve();
        }
      } else yield first.message;
      return { cursor: "end" };
    });
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(first.bytes);
    const stream = graffiti.discover([channel], {});
    try {
      expect((await stream.next()).value).toEqual({ object: first.object });
      await stream.return({ cursor: "" });
    } finally {
      release.resolve();
    }
    await closed.promise;
    expect(read).toHaveBeenCalledOnce();
  });

  test("continued discovery skips a schema false positive and delivers the next matching object", async () => {
    const graffiti = new ValidationGraffiti();
    const other = await graffiti.announcement("other");
    const match = await graffiti.announcement("match");
    serveMessages(graffiti, []);
    mockBucketDownloads(graffiti.services.buckets).mockImplementation(async (_, key) =>
      key === "other" ? other.bytes : match.bytes,
    );
    const schema = {
      properties: { value: { const: { text: "match" } } },
    } as const;
    const cursor = await finishDiscovery(graffiti.discover([channel], schema));
    expect(JSON.parse(cursor).schema).toEqual(schema);
    expect(JSON.parse(cursor).cursors[inboxEndpoint]).toBe("after-messages");

    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([other.message, match.message]),
    );
    const { entries } = await collectDiscovery(graffiti.continueDiscover<{}>(cursor));
    expect(entries).toEqual([{ object: match.object }]);
  });

  test.each(["initial", "continued"])(
    "retries a temporary object failure after %s discovery",
    async (start) => {
      const graffiti = new ValidationGraffiti();
      const first = await graffiti.announcement("first");
      const second = await graffiti.announcement("second");
      const third = await graffiti.announcement("third");
      serveMessages(graffiti, [first.message, second.message]);
      let cursor: string | undefined;
      if (start === "continued") {
        // First obtain a checkpoint before either object has arrived.
        graffiti.inboxes.query.mockReturnValueOnce(inboxStream([]));
        cursor = await finishDiscovery(graffiti.discover<{}>([channel], {}));
        graffiti.inboxes.query.mockReturnValueOnce(
          inboxStream([first.message, second.message]),
        );
      }
      const failure = new TypeError("Connection lost");
      const available = new Map([
        [second.message.messageId, second.bytes],
        [third.message.messageId, third.bytes],
      ]);
      const read = mockBucketDownloads(graffiti.services.buckets).mockImplementation(
        async (_, key) => {
          const bytes = available.get(key);
          if (!bytes) throw failure;
          return bytes;
        },
      );
      const result = await collectDiscovery(
        cursor
          ? graffiti.continueDiscover<{}>(cursor)
          : graffiti.discover<{}>([channel], {}),
      );

      expect(result.entries).toHaveLength(2);
      expect(result.entries).toContainEqual({ error: failure, origin: inboxEndpoint });
      expect(result.entries).toContainEqual({ object: second.object });
      expect(read).toHaveBeenCalledTimes(2); // No retry during this discovery.
      expect(JSON.parse(result.cursor).cursors[inboxEndpoint]).toBe("after-messages");
      expect(pendingReads(result.cursor)).toEqual([
        {
          id: first.message.messageId,
          url: first.object.url,
          delay: 1000,
          retryAt: now + 1000,
        },
      ]);
      // A poll before the retry is due still returns new objects and completes
      // without waiting or replaying the already delivered second object.
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([third.message]));
      const deferred = await collectDiscovery(
        graffiti.continueDiscover<{}>(result.cursor),
      );
      expect(deferred.entries).toEqual([{ object: third.object }]);
      expect(pendingReads(deferred.cursor)).toEqual(pendingReads(result.cursor));
      expect(read).toHaveBeenCalledTimes(3);

      // Only the failed message is replayed when a later poll finds it due.
      available.set(first.message.messageId, first.bytes);
      now += 1000;
      const recovered = await collectDiscovery(
        graffiti.continueDiscover<{}>(deferred.cursor),
      );
      expect(recovered.entries).toEqual([{ object: first.object }]);
      expect(pendingReads(recovered.cursor)).toEqual([]);
      expect(read).toHaveBeenCalledTimes(4);
    },
  );

  test("backs off actual failures, caps the delay, and still recovers", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("offline");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(
      new TypeError("Offline"),
    );
    let cursor = await finishDiscovery(graffiti.discover<{}>([channel], {}));

    for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      const pending = pendingReads(cursor);
      expect(pending).toEqual([
        { id: message.messageId, url: object.url, delay, retryAt: now + delay },
      ]);
      const attempts = read.mock.calls.length;
      // Skipped polls neither wait for the deadline nor increase the backoff.
      now += delay - 1;
      cursor = await finishDiscovery(graffiti.continueDiscover<{}>(cursor));
      expect(pendingReads(cursor)).toEqual(pending);
      expect(read).toHaveBeenCalledTimes(attempts);
      now++;
      cursor = await finishDiscovery(graffiti.continueDiscover<{}>(cursor));
      expect(read).toHaveBeenCalledTimes(attempts + 1);
    }

    // Repeated failures never become a permanent invalid/deleted state.
    read.mockResolvedValue(bytes);
    now += 60000;
    const recovered = await collectDiscovery(graffiti.continueDiscover<{}>(cursor));
    expect(recovered.entries).toEqual([{ object }]);
    expect(pendingReads(recovered.cursor)).toEqual([]);
  });

  test("bounds retries per poll without starving the remaining messages", async () => {
    const graffiti = new ValidationGraffiti();
    const announcements = await Promise.all(
      Array.from({ length: 34 }, (_, i) => graffiti.announcement(String(i))),
    );
    serveMessages(
      graffiti,
      announcements.map(({ message }) => message),
    );
    const read = mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(
      new TypeError("Offline"),
    );
    let cursor = await finishDiscovery(graffiti.discover<{}>([channel], {}));
    expect(read).toHaveBeenCalledTimes(34);

    now += 1000;
    cursor = await finishDiscovery(graffiti.continueDiscover<{}>(cursor));
    expect(read).toHaveBeenCalledTimes(34 + 32);
    // The failed retries are cooling down, so the next poll can attempt the
    // two previously deferred reads. No messages are lost to the retry budget.
    cursor = await finishDiscovery(graffiti.continueDiscover<{}>(cursor));
    const retriedKeys = read.mock.calls.slice(34).map(([, key]) => key);
    expect(new Set(retriedKeys)).toEqual(
      new Set(announcements.map(({ message }) => message.messageId)),
    );
    expect(read).toHaveBeenCalledTimes(34 + 34);
    expect(pendingReads(cursor)).toHaveLength(34);
  });

  test("pending reads survive a reload but expire with their receipt", async () => {
    const caches = mockCacheStorage();
    const first = new ValidationGraffiti();
    const { object, message, bytes } = await first.announcement("shared");
    serveMessages(first, [message]);
    const firstRead = mockBucketDownloads(first.services.buckets).mockRejectedValue(
      new TypeError("Offline"),
    );
    const cursor = await finishDiscovery(first.discover<{}>([channel], {}));

    // No service history is available to the new client.
    const reloaded = new ValidationGraffiti();
    serveMessages(reloaded, []);
    const secondRead = mockBucketDownloads(reloaded.services.buckets).mockResolvedValue(
      bytes,
    );
    const deferred = await finishDiscovery(reloaded.continueDiscover<{}>(cursor));
    expect(secondRead).not.toHaveBeenCalled();
    now += 1000;
    expect(
      (await collectDiscovery(reloaded.continueDiscover<{}>(deferred))).entries,
    ).toEqual([{ object }]);

    // The first consumer still receives the recovered object through its
    // own cursor, reusing verification performed by the other consumer.
    expect(
      (await collectDiscovery(first.continueDiscover<{}>(cursor))).entries,
    ).toEqual([{ object }]);
    expect(firstRead).toHaveBeenCalledTimes(1);
    expect(secondRead).toHaveBeenCalledTimes(1);

    // With the receipt gone the cursor can no longer retry this message.
    caches("verification-state").entries.clear();
    await expect(
      finishDiscovery(new ValidationGraffiti().continueDiscover<{}>(cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("a reused message ID cannot replace the payload in a verified receipt", async () => {
    mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("retained");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      bytes,
    );
    expect(
      (await collectDiscovery(graffiti.discover<{}>([channel], {}))).entries,
    ).toEqual([{ object }]);
    // The original payload is the one we can trust on a replay.
    expect(
      await graffiti.cache.payload(object.url, {
        scope: null,
        inbox: inboxEndpoint,
        id: message.messageId,
      }),
    ).toEqual(message.payload);
    const { entries } = await graffiti.cache.lookupUrl(object.url, null);
    expect(entries).toMatchObject([{ id: message.messageId, status: "verified" }]);
    const forged = structuredClone(message);
    forged.payload = inboxPayload(object, {
      storageBucketKey: "replacement-key",
      size: bytes.byteLength,
    });
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([forged]));
    const result = await collectDiscovery(graffiti.discover<{}>([channel], {}));
    expect(result.entries.length).toBeGreaterThan(0);
    expect(
      result.entries.every(
        (entry) => entry.error?.message === "Inbox changed an existing announcement",
      ),
    ).toBe(true);
    // A refresh skips the changed message and leaves the verified copy intact.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([forged]));
    await expect(
      graffiti.get<{}>(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    await expect(graffiti.get<{}>(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
    expect(read).toHaveBeenCalledTimes(1);

    // Reject just the changed message. Later valid messages still reach the reader.
    const next = await graffiti.announcement("next");
    read.mockResolvedValue(next.bytes);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([forged, next.message]));
    const { entries: results } = await collectDiscovery(
      graffiti.discover([channel], {}),
    );
    expect(results).toHaveLength(2);
    expect(results).toContainEqual({ error: expect.any(Error), origin: inboxEndpoint });
    expect(results).toContainEqual({ object: next.object });
  });

  test("does not advance past a failed read if its retry reference cannot be persisted", async () => {
    const caches = mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("failed-write");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.services.buckets)
      .mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValue(bytes);
    const write = caches("verification-state").put;
    write.mockRejectedValueOnce(new DOMException("Write failed", "QuotaExceededError"));
    const failed = await collectDiscovery(graffiti.discover<{}>([channel], {}));
    expect(write).toHaveBeenCalled();
    expect(failed.entries).toEqual([
      { error: expect.any(Error), origin: inboxEndpoint },
    ]);
    // Without a durable retry reference it is unsafe to advance this inbox.
    expect(JSON.parse(failed.cursor).cursors).toEqual({});
    expect(
      (await collectDiscovery(graffiti.continueDiscover<{}>(failed.cursor))).entries,
    ).toEqual([{ object }]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("does not let another reader resume private pending announcements", async () => {
    const graffiti = new ValidationGraffiti();
    const { message } = await graffiti.announcement("private-pending");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(
      new TypeError("Offline"),
    );
    const cursor = await finishDiscovery(
      graffiti.discover<{}>([channel], {}, { actor }),
    );
    now += 1000;
    await expect(
      finishDiscovery(graffiti.continueDiscover<{}>(cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorForbidden);
  });

  test("a concurrent deletion is visible to subsequent reads even if a result was queued", async () => {
    mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const first = await graffiti.announcement("slow");
    const second = await graffiti.announcement("cached");
    serveMessages(graffiti, [second.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      second.bytes,
    );
    await graffiti.get<{}>(second.object.url, {});
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([first.message, second.message]),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    read.mockImplementation(async () => {
      await blocked;
      return first.bytes;
    });
    const cached = vi.spyOn(graffiti.channelAttestations, "match");
    cached.mockClear();
    const discovery = collectDiscovery(graffiti.discover<{}>([channel], {}));
    try {
      await vi.waitFor(() => expect(cached).toHaveBeenCalled());
      // An in-flight scan may have already verified the second result.
      await graffiti.cache.retireKey(second.object.url, second.message.messageId);
      release();
      expect((await discovery).entries).toContainEqual({ object: first.object });
      await expect(graffiti.get(second.object.url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      expect(
        (await collectDiscovery(graffiti.discover([channel], {}))).entries,
      ).toEqual([]);
    } finally {
      release();
    }
  });

  test("keeps media hidden after retrying its failed read", async () => {
    const graffiti = new ValidationGraffiti();
    const media = await graffiti.announcement("media", "media");
    const good = await graffiti.announcement("object");
    serveMessages(graffiti, [media.message, good.message]);
    // Parallel validation can request these storage keys in either order.
    const read = mockBucketDownloads(graffiti.services.buckets).mockImplementation(
      async (_endpoint, key) => {
        if (key === "object") return good.bytes;
        throw new TypeError("Connection lost");
      },
    );

    // A failed media read is still retryable; it must not stop ordinary objects.
    const initial = await collectDiscovery(graffiti.discover<{}>([channel], {}));
    expect(initial.entries).toHaveLength(2);
    expect(initial.entries).toContainEqual({
      error: expect.any(Error),
      origin: inboxEndpoint,
    });
    expect(initial.entries).toContainEqual({ object: good.object });
    // Once validated, the media record stays outside ordinary discovery.
    now += 1000;
    read.mockResolvedValue(media.bytes);
    const recovered = await collectDiscovery(
      graffiti.continueDiscover<{}>(initial.cursor),
    );
    expect(recovered.entries).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test.each([
    { problem: "a DID outage", error: new Error("Resolver offline") },
    { problem: "a missing DID", error: new GraffitiErrorNotFound("DID not found") },
    { problem: "a missing storage service", error: undefined },
  ])(
    "does not mistake $problem for a deletion",
    async ({ error }) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("object");
      serveMessages(graffiti, [message]);
      const resolve = vi.mocked(graffiti.services.dids.resolve);
      if (error) resolve.mockRejectedValueOnce(error);
      else resolve.mockResolvedValueOnce({ id: actor });
      mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(bytes);

      const initial = await collectDiscovery(graffiti.discover<{}>([channel], {}));
      expect(initial.entries).toEqual([
        { error: expect.any(Error), origin: inboxEndpoint },
      ]);
      now += 1000;
      expect(
        (await collectDiscovery(graffiti.continueDiscover<{}>(initial.cursor))).entries,
      ).toEqual([{ object }]);
    },
  );

  test("a failed read can use a concurrent verification on the next poll", async () => {
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("shared");
    serveMessages(graffiti, [message]);
    const started = Promise.withResolvers<void>();
    const slow = Promise.withResolvers<Uint8Array>();
    const read = mockBucketDownloads(graffiti.buckets)
      .mockImplementationOnce(() => {
        started.resolve();
        return slow.promise;
      })
      .mockResolvedValue(bytes);
    const earlier = collectDiscovery(graffiti.discover([channel], {}));
    await started.promise;
    try {
      expect(
        (await collectDiscovery(graffiti.discover([channel], {}))).entries,
      ).toEqual([{ object }]);
    } finally {
      slow.reject(new TypeError("Connection lost"));
    }
    const failed = await earlier;
    expect(failed.entries).toEqual([
      { error: expect.any(TypeError), origin: inboxEndpoint },
    ]);
    read.mockClear();
    now += 1000;
    const next = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(next.entries).toEqual([{ object }]);
    expect(read).not.toHaveBeenCalled();
  });

  test("a concurrent verification cannot hide a failed URL refresh", async () => {
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("refresh");
    serveMessages(graffiti, [message]);
    const started = Promise.withResolvers<void>();
    const slow = Promise.withResolvers<Uint8Array>();
    mockBucketDownloads(graffiti.buckets)
      .mockImplementationOnce(() => {
        started.resolve();
        return slow.promise;
      })
      .mockResolvedValue(bytes);
    const failure = new TypeError("Connection lost");
    const refresh = graffiti.get(object.url, {}, { refresh: true });
    await started.promise;
    try {
      expect(
        (await collectDiscovery(graffiti.discover([channel], {}))).entries,
      ).toEqual([{ object }]);
    } finally {
      slow.reject(failure);
    }
    await expect(refresh).rejects.toBe(failure);
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
  });

  test("reports and retries both concurrent reads affected by one bucket failure", async () => {
    const graffiti = new ValidationGraffiti();
    const first = await graffiti.announcement("post-a");
    const second = await graffiti.announcement("post-b");
    serveMessages(graffiti, [first.message, second.message]);
    // Both reads fail together, regardless of how an adapter batches requests.
    const failure = new TypeError("Connection lost");
    const batch = Promise.withResolvers<Uint8Array>();
    const read = mockBucketDownloads(graffiti.services.buckets).mockReturnValue(
      batch.promise,
    );
    const pending = collectDiscovery(graffiti.discover<{}>([channel], {}));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    batch.reject(failure);

    const initial = await pending;
    expect(initial.entries).toEqual(
      [first, second].map(() => ({
        error: failure,
        origin: inboxEndpoint,
      })),
    );
    expect(read).toHaveBeenCalledTimes(2);
    read.mockImplementation(async (_, key) =>
      key === first.message.messageId ? first.bytes : second.bytes,
    );
    now += 1000;
    const { entries } = await collectDiscovery(
      graffiti.continueDiscover<{}>(initial.cursor),
    );
    expect(entries).toHaveLength(2);
    expect(entries).toContainEqual({ object: first.object });
    expect(entries).toContainEqual({ object: second.object });
    expect(read).toHaveBeenCalledTimes(4);
  });

  test.each(["xyz", "uAA"])(
    "rejects an invalid content address (%s) before looking up storage",
    async (address) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("bad");
      const url = graffiti.objectUrlEncoder.encode(actor, address);
      message.payload = inboxPayload(
        { ...object, url },
        { storageBucketKey: "bad", size: bytes.length },
      );
      serveMessages(graffiti, [message]);
      const read = mockBucketDownloads(graffiti.buckets).mockRejectedValue(
        new TypeError("Offline"),
      );

      const { entries, cursor } = await collectDiscovery(
        graffiti.discover([channel], {}),
      );
      expect(entries).toEqual([{ error: expect.any(Error), origin: inboxEndpoint }]);
      expect(graffiti.dids.resolve).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(pendingReads(cursor)).toEqual([]);
    },
  );

  test.each(["contents", "metadata"])(
    "reports invalid %s without stopping discovery or holding its checkpoint",
    async (invalid) => {
      const graffiti = new ValidationGraffiti();
      const bad = await graffiti.announcement("bad");
      const good = await graffiti.announcement("good");
      if (invalid === "contents") bad.bytes[bad.bytes.length - 1] ^= 1;
      else bad.message.payload = new Uint8Array();
      serveMessages(graffiti, [bad.message, good.message]);
      mockBucketDownloads(graffiti.services.buckets).mockImplementation(
        async (_endpoint, key) => (key === "bad" ? bad.bytes : good.bytes),
      );

      const result = await collectDiscovery(graffiti.discover<{}>([channel], {}));
      expect(result.entries).toHaveLength(2);
      expect(result.entries).toContainEqual({
        error: expect.any(Error),
        origin: inboxEndpoint,
      });
      expect(result.entries).toContainEqual({ object: good.object });
      // A proven-invalid message is complete, so it must not keep replaying
      // on every poll and prevent the inbox checkpoint from advancing.
      expect(JSON.parse(result.cursor).cursors[inboxEndpoint]).toEqual(
        expect.any(String),
      );
      expect(
        (await collectDiscovery(graffiti.continueDiscover<{}>(result.cursor))).entries,
      ).toEqual([]);
    },
  );

  test.each(["DID", "bucket"])(
    "get reports a %s outage when the cached announcement is no longer in the inbox",
    async (service) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      serveMessages(graffiti, [message]);
      const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
      const original = await graffiti.get(object.url, {});

      graffiti.inboxes.query.mockImplementation(() => inboxStream([]));
      const failure = new TypeError(`${service} offline`);
      if (service === "DID") {
        vi.mocked(graffiti.dids.resolve).mockRejectedValueOnce(failure);
        await expect(graffiti.get(object.url, {})).rejects.toMatchObject({
          cause: failure,
        });
      } else {
        read.mockRejectedValueOnce(failure);
        await expect(graffiti.get(object.url, {})).rejects.toBe(failure);
      }

      // A temporary failure leaves the verified key available for another read.
      graffiti.inboxes.query.mockClear();
      await expect(graffiti.get(object.url, {})).resolves.toEqual(original);
      expect(graffiti.inboxes.query).not.toHaveBeenCalled();
    },
  );

  test.each([true, false])(
    "get accepts a fresh verified copy despite another key failing (failed key first: %s)",
    async (failedFirst) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("live");
      const other = {
        ...message,
        messageId: "offline",
        payload: inboxPayload(object, {
          storageBucketKey: "offline",
          size: bytes.length,
        }),
      };
      mockSession(graffiti);
      serveMessages(graffiti, failedFirst ? [other, message] : [message, other]);
      const failure = new TypeError("Offline");
      mockBucketDownloads(graffiti.buckets).mockImplementation(async (_, key) => {
        if (key === "offline") throw failure;
        return bytes;
      });
      const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
      const session = { actor };
      await expect(
        graffiti.get(object.url, {}, { session, refresh: true }),
      ).resolves.toEqual(object);
      await expect(graffiti.delete(object.url, session)).rejects.toBe(failure);
      expect(remove).not.toHaveBeenCalled();
    },
  );

  test.each(["get", "delete"])(
    "%s propagates an object read error instead of treating it as absence",
    async (method) => {
      const caches = mockCacheStorage();
      const graffiti = new ValidationGraffiti();
      const { object, message } = await graffiti.announcement("object");
      const malformed = { messageId: "malformed", payload: new Uint8Array() };
      serveMessages(graffiti, [malformed, message]);
      mockSession(graffiti);
      const failure = new TypeError("Offline");
      mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(failure);
      const remove = vi.spyOn(graffiti.services.buckets, "delete").mockResolvedValue();

      await expect(
        method === "get"
          ? graffiti.get<{}>(object.url, {}, { actor })
          : graffiti.delete(object.url, { actor }),
      ).rejects.toBe(failure);
      expect(remove).not.toHaveBeenCalled();
      // Neither operation can resume a discovery cursor.
      expect(caches("verification-state").entries.size).toBe(0);
    },
  );

  test("a failed bucket read preserves the session and discovery cursor", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("object");
    serveMessages(graffiti, [message]);
    const forget = mockSession(graffiti);
    const failure = new Error("Bucket unavailable");
    mockBucketDownloads(graffiti.buckets)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(bytes);

    const initial = await collectDiscovery(
      graffiti.discover<{}>([channel], {}, { actor }),
    );
    expect(initial.entries).toEqual([{ error: failure, origin: inboxEndpoint }]);
    now += 1000;
    const retry = await collectDiscovery(
      graffiti.continueDiscover<{}>(initial.cursor, { actor }),
    );
    expect(retry.entries).toEqual([{ object }]);
    expect(forget).not.toHaveBeenCalled();
  });

  test("an authenticated inbox failure still forgets the rejected session", async () => {
    const graffiti = new ValidationGraffiti();
    const forget = mockSession(graffiti);
    const failure = new GraffitiErrorUnauthorized("Invalid inbox token");
    graffiti.inboxes.query.mockImplementation(() => {
      throw failure;
    });
    const result = await collectDiscovery(
      graffiti.discover<{}>([channel], {}, { actor }),
    );
    expect(result.entries).toEqual([{ error: failure, origin: inboxEndpoint }]);
    expect(forget).toHaveBeenCalledWith(actor);
  });
});
