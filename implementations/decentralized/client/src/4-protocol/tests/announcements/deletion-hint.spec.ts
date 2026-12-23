import { mockBucketDownloads } from "./bucket-fixture.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorTooLarge,
} from "@graffiti-garden/api";
import {
  inboxPayload,
  inboxPayloads,
  personalChannel,
  ValidationGraffiti,
  serveMessages,
  inboxStream,
  collectDiscovery,
  mockSession,
  actor,
  bucketEndpoint,
  inboxEndpoint,
  channel,
} from "./discovery-fixture.js";
import type { InboxMessage } from "../../../1-services/index.js";
import { encodingMethods } from "../../src/methods.js";
import { mockCacheStorage } from "./cache/mock-cache-storage.js";

function hint(message: InboxMessage): InboxMessage {
  const { objectUrl } = inboxPayloads.decode(message.payload);
  return {
    messageId: "hint",
    pinnedByMe: false,
    payload: inboxPayloads.encode(encodingMethods.inboxPayload, {
      objectUrl,
    }),
  };
}

describe("Verified deletion hints", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("a partial personal announcement cannot replace the complete one for get or delete", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement(
      "original",
      undefined,
      ["garden", "party"],
    );
    const partial = { ...object, channels: ["garden"] };
    const laterCopy = {
      messageId: "later",
      pinnedByMe: false,
      payload: inboxPayload(partial, {
        key: "later",
        size: bytes.byteLength,
      }),
    };
    serveMessages(graffiti, [message, laterCopy]);
    mockSession(graffiti);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    const send = vi.spyOn(graffiti.inboxService, "send").mockResolvedValue("hint");

    const session = { actor };
    expect(await graffiti.get(object.url, {}, { session, refresh: true })).toEqual(
      object,
    );
    expect(await graffiti.delete(object.url, session)).toEqual(object);
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      bucketEndpoint,
      "original",
      "session-token",
    );
    expect(send.mock.calls[0][1].channels).toEqual(
      await Promise.all(object.channels.map((name) => personalChannel(actor, name))),
    );
  });

  test("a forwarded ticket for someone else cannot block deletion when its key is unavailable", async () => {
    const graffiti = new ValidationGraffiti();
    const recipient = "did:web:bob.test";
    const { object, recordBytes, allowedTickets } =
      await graffiti.prepareForStorage<{}>(
        { value: {}, channels: [channel], allowed: [recipient] },
        actor,
      );
    const ticket = { actor: recipient, ticket: allowedTickets![0] };
    const size = recordBytes.byteLength;
    serveMessages(graffiti, [
      {
        messageId: "forwarded",
        payload: inboxPayload(
          object,
          { key: "old", size },
          { allowed: { ...ticket, index: 0 } },
        ),
      },
      {
        messageId: "original",
        payload: inboxPayload(object, { key: "current", size }, { allowed: [ticket] }),
      },
    ]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockImplementation(
      async (_, key) => {
        if (key === "old") throw new Error("Unavailable");
        return recordBytes;
      },
    );
    vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    await expect(graffiti.delete(object.url, { actor })).resolves.toEqual(object);
    const keys = read.mock.calls.map(([, key]) => key);
    expect(new Set(keys)).toEqual(new Set(["current"]));
  });

  test("a false hint cannot block deletion or force another bucket read", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [hint(message), message]);
    mockSession(graffiti);
    const download = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockRejectedValue(new Error("Offline"));
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

    await expect(graffiti.delete(object.url, { actor })).resolves.toEqual(object);
    expect(remove).toHaveBeenCalledWith(bucketEndpoint, "original", "session-token");
    // The first lookup gets the object. The second can reuse its bytes.
    expect(download).toHaveBeenCalledOnce();
    expect(has).not.toHaveBeenCalled();
  });

  test("delete checks for new keys and downloads only the new copy", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("old");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const download = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await graffiti.get(object.url, {}, { actor });
    download.mockClear();

    // Another device rotated the key while we were offline. An ordinary
    // lookup can still find the object at the old key in the cache.
    const replacement = {
      messageId: "replacement",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockImplementation((_endpoint, _query, options) =>
      inboxStream(options?.refresh ? [message, replacement] : [message]),
    );
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

    await graffiti.delete(object.url, { actor });
    expect(download.mock.calls.map(([, key]) => key)).toEqual(["new"]);
    expect(remove.mock.calls.map(([, key]) => key).sort()).toEqual(["new", "old"]);
  });

  test.each([true, false])(
    "a queued delete loses the original announcement (key history retained: %s)",
    async (retained) => {
      const caches = mockCacheStorage();
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      mockSession(graffiti);
      serveMessages(graffiti, [message]);
      mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
      const send = vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

      // The outbox has the object, but its announcement is gone when we refresh.
      graffiti.inboxes.query.mockImplementation((_endpoint, _query, options) => {
        if (!options?.refresh) return inboxStream([message]);
        if (!retained) caches("object-storage-keys").entries.clear();
        return inboxStream([]);
      });
      const session = { actor };
      await graffiti.delete(object.url, session);
      const flushed = graffiti.flush(object.url, session);
      if (retained) {
        await flushed;
        expect(remove).toHaveBeenCalledExactlyOnceWith(
          bucketEndpoint,
          "original",
          "session-token",
        );
        expect(send).toHaveBeenCalledOnce();
      } else {
        await expect(flushed).rejects.toThrow();
        expect(remove).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
    },
  );

  test("a forged announcement cannot make the author delete another object's key", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    expect(await graffiti.get(object.url, {}, { actor })).toEqual(object);

    // The URL is familiar, but the only announcement now points to another post.
    const other = await graffiti.announcement("other");
    const forged = {
      messageId: "forged",
      payload: inboxPayload(object, { key: "other", size: other.bytes.length }),
    };
    graffiti.inboxes.query.mockImplementation((_endpoint, _query, options) =>
      inboxStream(options?.refresh ? [forged] : [message]),
    );
    read.mockResolvedValue(other.bytes);
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    await expect(graffiti.delete(object.url, { actor })).resolves.toEqual(object);
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      bucketEndpoint,
      "original",
      "session-token",
    );
  });

  test("moving the bucket preserves the URL while old and new DID resolutions overlap", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("key");
    serveMessages(graffiti, [message]);
    const next = "https://new.example.test/bucket";
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    for (const serviceEndpoint of [bucketEndpoint, next, bucketEndpoint, next]) {
      vi.mocked(graffiti.dids.resolve).mockResolvedValue({
        id: actor,
        service: [
          {
            id: "#graffitiStorageBucket",
            type: "GraffitiStorageBucket",
            serviceEndpoint,
          },
        ],
      });
      const found = await graffiti.get(object.url, {}, { refresh: true });
      expect(found.url).toBe(object.url);
      expect(read).toHaveBeenLastCalledWith(
        serviceEndpoint,
        "key",
        expect.objectContaining({ maxBytes: bytes.byteLength }),
      );
      expect(read.mock.lastCall?.[2]?.refresh).not.toBe(false);
    }
  });

  test("deletion never sends verified keys to a bucket from an old session", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    mockSession(graffiti);
    serveMessages(graffiti, [message]);
    vi.mocked(graffiti.dids.resolve).mockResolvedValue({
      id: actor,
      service: [
        {
          id: "#graffitiStorageBucket",
          type: "GraffitiStorageBucket",
          serviceEndpoint: "https://new.test/bucket",
        },
      ],
    });
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    await expect(graffiti.delete(object.url, { actor })).rejects.toBeInstanceOf(
      GraffitiErrorForbidden,
    );
    expect(remove).not.toHaveBeenCalled();
  });

  test("rejects malformed inbox payloads before reading storage", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    original.message.payload = new Uint8Array();
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets);
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual([
      {
        error: expect.objectContaining({
          message: "Invalid inbox message metadata",
        }),
        origin: inboxEndpoint,
      },
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  test.each([true, false])(
    "lookup and deletion use only verified, live keys (good copy first: %s)",
    async (goodFirst) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("live");
      const unrelated = await graffiti.announcement("unrelated");
      const copy = (id: string, key: string, size = bytes.byteLength) => ({
        messageId: id,
        payload: inboxPayload(object, { key, size }),
        pinnedByMe: false,
      });
      const other = [
        { ...message, messageId: "malformed", payload: new Uint8Array() },
        copy("dead", "previous"),
        copy("wrong value", "unrelated"),
        copy("wrong size", "live", 1),
        {
          ...copy("wrong channels", "live"),
          payload: inboxPayload(
            { ...object, channels: ["invented"] },
            {
              key: "live",
              size: bytes.byteLength,
            },
          ),
        },
      ];
      serveMessages(graffiti, goodFirst ? [message, ...other] : [...other, message]);
      mockSession(graffiti);
      mockBucketDownloads(graffiti.buckets).mockImplementation(
        async (_, key, options) => {
          if (key === "previous") throw new GraffitiErrorNotFound("Gone");
          if (options?.maxBytes === 1) throw new GraffitiErrorTooLarge("Too small");
          return key === "unrelated" ? unrelated.bytes : bytes;
        },
      );
      const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
      vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

      expect(await graffiti.get(object.url, {}, { actor })).toEqual(object);
      expect(await graffiti.delete(object.url, { actor })).toEqual(object);
      expect(remove).toHaveBeenCalledExactlyOnceWith(
        bucketEndpoint,
        "live",
        "session-token",
      );
      expect(graffiti.inboxes.pin).toHaveBeenCalled();
      for (const args of graffiti.inboxes.pin.mock.calls)
        expect(args).toEqual([inboxEndpoint, "live", "session-token"]);
    },
  );

  test("an author can rotate keys without changing the URL using a complete personal copy", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("old", undefined, [
      "garden",
      "party",
    ]);
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    expect(await graffiti.get(object.url, {}, { actor })).toEqual(object);
    const replacement = {
      ...message,
      messageId: "replacement",
      payload: inboxPayload(object, {
        key: "new",
        size: bytes.byteLength,
      }),
    };
    read.mockClear().mockImplementation(async (_, key) => {
      if (key === "old") throw new GraffitiErrorNotFound("Retired");
      return bytes;
    });
    // A new URL query includes the old and replacement announcements.
    graffiti.inboxes.query.mockImplementation(() =>
      inboxStream([message, replacement]),
    );
    expect(
      await graffiti.get(object.url, {}, { session: { actor }, refresh: true }),
    ).toEqual(object);
    expect(await graffiti.get(object.url, {}, { actor })).toEqual(object);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    expect(await graffiti.delete(object.url, { actor })).toEqual(object);
    // Cached bytes aren't evidence that the old location is still live.
    for (const [, key, options] of read.mock.calls)
      if (key === "old") expect(options?.refresh).not.toBe(false);
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      bucketEndpoint,
      "new",
      "session-token",
    );
  });

  test("ignores hints for objects which were never verified", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [hint(original.message)]);
    const read = mockBucketDownloads(graffiti.services.buckets);
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual(
      [],
    );
    expect(read).not.toHaveBeenCalled();
  });

  test.each(["hint", "404"])(
    "a %s expires a cursor if only the saved message survives a reload",
    async (evidence) => {
      const caches = mockCacheStorage();
      const first = new ValidationGraffiti();
      const { object, message, bytes } = await first.announcement("original");
      serveMessages(first, [message]);
      mockBucketDownloads(first.buckets).mockResolvedValue(bytes);
      const initial = await collectDiscovery(first.discover([channel], {}));
      expect(initial.entries).toEqual([{ object }]);

      caches("object-storage-keys").entries.clear();
      const reloaded = new ValidationGraffiti();
      const deletion = hint(message);
      serveMessages(reloaded, [deletion]);
      const arrival = evidence === "hint" ? deletion : message;
      reloaded.inboxes.query.mockReturnValueOnce(inboxStream([arrival]));
      const read = mockBucketDownloads(reloaded.buckets).mockRejectedValue(
        new GraffitiErrorNotFound("Gone"),
      );
      await expect(
        collectDiscovery(reloaded.continueDiscover(initial.cursor)),
      ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      read.mockClear();
      await expect(reloaded.get(object.url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      expect(read).not.toHaveBeenCalled();

      const rebuilt = await collectDiscovery(reloaded.discover([channel], {}));
      expect(rebuilt.entries).toEqual([]);
      expect(
        (await collectDiscovery(reloaded.continueDiscover(rebuilt.cursor))).entries,
      ).toEqual([]);
    },
  );

  test.each([true, false])(
    "an author's deletion depends on keeping the complete announcement (evicted: %s)",
    async (evicted) => {
      const caches = mockCacheStorage();
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement(
        "full",
        undefined,
        [channel, "other"],
      );
      const partial = {
        ...message,
        messageId: "partial",
        payload: inboxPayload(
          { ...object, channels: [] },
          {
            key: "full",
            size: bytes.length,
          },
        ),
      };
      mockSession(graffiti);
      serveMessages(graffiti, [partial]);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      // An incomplete announcement can never supply the author's view.
      await expect(graffiti.get(object.url, {}, { actor })).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message, partial]));
      const initial = await collectDiscovery(
        graffiti.discover([channel], {}, { actor }),
      );
      expect(initial.entries).toHaveLength(2);
      expect(initial.entries).toContainEqual({ object });
      expect(initial.entries).toContainEqual({
        error: expect.any(Error),
        origin: inboxEndpoint,
      });

      // A false hint can still be dismissed by reading the live key.
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
      const live = await collectDiscovery(
        graffiti.continueDiscover(initial.cursor, { actor }),
      );
      expect(live.entries).toEqual([]);

      if (evicted) caches("test-messages").entries.clear();

      // Only the verified ID can recover the author's original disclosures.
      read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      graffiti.inboxes.query.mockReturnValueOnce(
        inboxStream([{ ...hint(message), messageId: "confirmed" }]),
      );
      const deletion = collectDiscovery(
        graffiti.continueDiscover(live.cursor, { actor }),
      );
      if (evicted)
        await expect(deletion).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      else expect((await deletion).entries).toEqual([{ tombstone: true, object }]);
      expect(graffiti.inboxes.unpin).not.toHaveBeenCalledWith(
        inboxEndpoint,
        partial.messageId,
        "session-token",
      );
      if (!evicted)
        expect(graffiti.inboxes.unpin).toHaveBeenCalledWith(
          inboxEndpoint,
          message.messageId,
          "session-token",
        );

      // An app restarting discovery should be able to rebuild immediately.
      const rebuilt = await collectDiscovery(
        graffiti.discover([channel], {}, { actor }),
      );
      expect(rebuilt.entries).toEqual([]);
      const next = await collectDiscovery(
        graffiti.continueDiscover(rebuilt.cursor, { actor }),
      );
      expect(next.entries).toEqual([]);
    },
  );

  test("losing the reader's history only expires a cursor after confirming deletion", async () => {
    const stores = mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message, { ...message, messageId: "copy" }]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([{ object }]);

    stores("reader-announcements").entries.clear();
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const live = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(live.entries).toEqual([]);

    has.mockResolvedValue(false);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    await expect(
      collectDiscovery(graffiti.continueDiscover(live.cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("a missing message does not lose the current key or a confirmed deletion", async () => {
    const stores = mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("old");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const replacement = {
      ...message,
      messageId: "replacement",
      payload: inboxPayload(object, {
        key: "new",
        size: bytes.byteLength,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    const rotated = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    const bodies = stores("test-messages").entries;
    for (const id of bodies.keys()) {
      if (id.includes("replacement")) bodies.delete(id);
    }

    // The current key is part of the URL index, even if this copy was evicted.
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const live = await collectDiscovery(graffiti.continueDiscover(rotated.cursor));
    expect(live.entries).toEqual([]);
    expect(has).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "new");

    // The surviving original is enough to reconstruct the tombstone.
    has.mockResolvedValue(false);
    read.mockRejectedValue(new GraffitiErrorNotFound());
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const deleted = await collectDiscovery(graffiti.continueDiscover(live.cursor));
    expect(deleted.entries).toEqual([{ object, tombstone: true }]);
    const reopened = new ValidationGraffiti();
    serveMessages(reopened, [message, replacement]);
    const reload = mockBucketDownloads(reopened.buckets).mockRejectedValue(
      new GraffitiErrorNotFound(),
    );
    // Losing a message does not make the cached bytes live again.
    await expect(reopened.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    for (const [, , options] of reload.mock.calls)
      expect(options?.refresh).not.toBe(false);
  });

  test.each([true, false])(
    "a 404 expires a cursor that lost the reader's only announcement (ID lost: %s)",
    async (lostId) => {
      const stores = mockCacheStorage();
      const graffiti = new ValidationGraffiti();
      const { message, object, bytes } = await graffiti.announcement("original");
      serveMessages(graffiti, [message]);
      mockSession(graffiti);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);

      // The two readers share a storage key. Lose the URL entry or
      // just the body of the author's personal message.
      await graffiti.get(object.url, {});
      const first = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      expect(first.entries).toEqual([{ object }]);
      if (lostId) {
        stores("reader-announcements").entries.clear();
      } else {
        const bodies = stores("test-messages").entries;
        for (const key of bodies.keys()) {
          if (key.includes("session-token")) bodies.delete(key);
        }
      }

      // Simulate a real bucket miss on the resend, even if the adapter
      // could otherwise serve bytes from the guest's earlier read.
      read.mockRejectedValue(new GraffitiErrorNotFound());
      vi.mocked(graffiti.buckets.get).mockRejectedValueOnce(
        new GraffitiErrorNotFound(),
      );
      graffiti.inboxes.query.mockReturnValueOnce(
        inboxStream([{ ...message, messageId: "second" }, hint(message)]),
      );
      await expect(
        collectDiscovery(graffiti.continueDiscover(first.cursor, { actor })),
      ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);

      // The guest's cached result is still invalidated by the confirmed miss.
      await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
    },
  );

  test("an empty continuation leaves the previously verified object alone", async () => {
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    expect(initial.entries).toEqual([{ object }]);

    read.mockClear();
    const changes = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(changes.entries).toEqual([]);
    const replay = await collectDiscovery(
      graffiti.discover([channel], {}, { refresh: false }),
    );
    expect(replay.entries).toEqual([{ object }]);
    expect(read).not.toHaveBeenCalled();
  });

  test("a URL verified only by a signed-in reader cannot expire a guest's cursor", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const signedIn = await collectDiscovery(
      graffiti.discover([channel], {}, { actor }),
    );
    expect(signedIn.entries).toEqual([{ object }]);

    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([]));
    const guest = await collectDiscovery(graffiti.discover([channel], {}));
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    expect(guest.entries).toEqual([]);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    read.mockClear();
    expect(
      (await collectDiscovery(graffiti.continueDiscover(guest.cursor))).entries,
    ).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(has).not.toHaveBeenCalled();
  });

  test.each(["available", "evicted"])(
    "each cursor handles the same missing key when the original bytes are %s",
    async (bytesState) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      serveMessages(graffiti, [message]);
      const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
      const first = await collectDiscovery(graffiti.discover([channel], {}));
      const second = await collectDiscovery(
        graffiti.discover([channel], { required: ["value"] }),
      );
      expect(first.entries).toEqual([{ object }]);
      expect(second.entries).toEqual([{ object }]);

      // Both searches see a new message pointing to the same missing key.
      // Only the original announcement can supply the tombstone's channels.
      const copy = {
        messageId: "another",
        payload: inboxPayload(
          { ...object, channels: ["forged"] },
          { key: "original", size: bytes.length },
        ),
      };
      graffiti.inboxes.query.mockImplementation(() => inboxStream([copy]));
      // A bucket may go to storage even when cache reuse is allowed. A later
      // request for the tombstone may still recover the original bytes.
      read.mockRejectedValueOnce(new GraffitiErrorNotFound());
      read.mockImplementation(async (_, __, options) => {
        if (bytesState === "available" && options?.refresh === false) return bytes;
        throw new GraffitiErrorNotFound();
      });
      for (const { cursor } of [first, second]) {
        const next = collectDiscovery(graffiti.continueDiscover(cursor));
        if (bytesState === "evicted")
          await expect(next).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
        else expect((await next).entries).toEqual([{ object, tombstone: true }]);
      }
      await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
    },
  );

  test("repeated misses for one URL read the saved message only once per poll", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    const copies = Array.from({ length: 12 }, (_, i) => ({
      ...message,
      messageId: String(i),
    }));
    serveMessages(graffiti, copies);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));

    // Another poll has already confirmed the deletion. This cursor still
    // needs the original object, even if it only sees repeated announcements.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    graffiti.inboxes.getMessage.mockClear();
    read.mockRejectedValue(new GraffitiErrorNotFound());
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream(
        copies.map((copy) => ({ ...copy, messageId: `again-${copy.messageId}` })),
      ),
    );
    const next = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(next.entries).toEqual([{ object, tombstone: true }]);
    expect(graffiti.inboxes.getMessage).toHaveBeenCalledOnce();
  });

  test.each(["missing", "offline"])(
    "rotation preserves the first message for tombstones even when it is %s",
    async (failure) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      const copy = {
        messageId: "copy",
        payload: inboxPayload(object, { key: "rotated", size: bytes.length }),
      };
      serveMessages(graffiti, [message]);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      const first = await collectDiscovery(graffiti.discover([channel], {}));
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([copy]));
      const moved = await collectDiscovery(graffiti.continueDiscover(first.cursor));
      expect(moved.entries).toEqual([{ object }]);

      const offline = new TypeError("Offline");
      if (failure === "offline")
        graffiti.inboxes.getMessage.mockRejectedValueOnce(offline);
      else graffiti.inboxes.getMessage.mockResolvedValueOnce(undefined);
      read.mockRejectedValue(new GraffitiErrorNotFound());
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
      const next = collectDiscovery(graffiti.continueDiscover(moved.cursor));
      if (failure === "missing")
        await expect(next).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      else
        expect((await next).entries).toEqual([
          { error: offline, origin: inboxEndpoint },
        ]);
      expect(graffiti.inboxes.getMessage).toHaveBeenCalledExactlyOnceWith(
        inboxEndpoint,
        message.messageId,
        { token: undefined },
      );
    },
  );

  test("two discoveries can both retract a post after its storage key changes", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("A");
    const rotated = {
      messageId: "rotated",
      payload: inboxPayload(object, { key: "B", size: bytes.length }),
    };

    // The first discovery sees the original announcement, then the rotation.
    serveMessages(graffiti, [message]);
    const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([{ object }]);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated]));
    const updated = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(updated.entries).toEqual([{ object }]);

    // A second discovery only knows the new announcement.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated]));
    const second = await collectDiscovery(
      graffiti.discover([channel], { required: ["value"] }),
    );
    expect(second.entries).toEqual([{ object }]);

    // Both keys are gone. Cached bytes are still available for tombstones.
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    read.mockImplementation(async (_, __, options) => {
      if (options?.refresh === false) return bytes;
      throw new GraffitiErrorNotFound();
    });

    // One cursor gets a deletion hint and confirms both keys are missing.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const deleted = await collectDiscovery(graffiti.continueDiscover(updated.cursor));
    expect(deleted.entries).toEqual([{ object, tombstone: true }]);

    // The other only gets a resend pointing to B. It still owes the app a tombstone.
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([{ ...rotated, messageId: "resend" }]),
    );
    const next = await collectDiscovery(graffiti.continueDiscover(second.cursor));
    expect(next.entries).toEqual([{ object, tombstone: true }]);
  });

  test("a resend in a different inbox cannot displace the original message", async () => {
    const other = "https://example.test/other";
    const graffiti = new ValidationGraffiti([inboxEndpoint, other]);
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, []);
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream(endpoint === inboxEndpoint ? [message] : []),
    );
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([{ object }]);

    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream(endpoint === other ? [{ ...message, messageId: "resend" }] : []),
    );
    const second = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(second.entries).toEqual([{ object }]);

    // Only the original remains available when we need the tombstone.
    graffiti.inboxes.getMessage.mockImplementation(async (endpoint, id) =>
      endpoint === inboxEndpoint && id === message.messageId ? message : undefined,
    );
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream(endpoint === inboxEndpoint ? [hint(message)] : []),
    );
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    const next = await collectDiscovery(graffiti.continueDiscover(second.cursor));
    expect(next.entries).toEqual([{ object, tombstone: true }]);
    expect(graffiti.inboxes.getMessage).toHaveBeenCalledOnce();
  });

  test("losing the first copy cannot turn a false deletion hint into an expired cursor", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));

    // The original is gone from the inbox, but its key is still live.
    graffiti.inboxes.getMessage.mockResolvedValue(undefined);
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const live = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(live.entries).toEqual([]);
    expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();

    // A normal URL lookup can still search the inbox for a new copy.
    const resend = { ...message, messageId: "resend" };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([resend]));
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });

    // Only a confirmed deletion needs the original message for a tombstone.
    has.mockResolvedValue(false);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    await expect(
      collectDiscovery(graffiti.continueDiscover(live.cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("a temporary failure to recover the original message retries only the tombstone", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));

    // A second announcement for the missing key should wait for the same retry.
    const resend = { ...message, messageId: "resend" };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message), resend]));
    read.mockRejectedValue(new GraffitiErrorNotFound());
    const offline = new TypeError("Offline");
    graffiti.inboxes.getMessage.mockRejectedValueOnce(offline);
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    const failed = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(failed.entries).toEqual([{ error: offline, origin: inboxEndpoint }]);
    expect(graffiti.inboxes.getMessage).toHaveBeenCalledOnce();

    clock.mockReturnValue(Date.now() + 60_000);
    const retry = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(retry.entries).toEqual([{ object, tombstone: true }]);
    expect(has).toHaveBeenCalledOnce();
  });

  test("a resend can reuse the bytes but must prove its own channel claims", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const has = vi.spyOn(graffiti.buckets, "has");
    const first = await collectDiscovery(graffiti.discover([channel], {}));

    read.mockClear();
    const forged = {
      messageId: "forged",
      payload: inboxPayload(
        { ...object, channels: ["invented"] },
        { key: "original", size: bytes.length },
      ),
    };
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([forged, { ...message, messageId: "copy" }]),
    );
    const next = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(next.entries).toContainEqual({ object });
    expect(next.entries).toContainEqual({
      error: expect.any(Error),
      origin: inboxEndpoint,
    });
    expect(read).not.toHaveBeenCalled();
    expect(has).not.toHaveBeenCalled();
    expect(await graffiti.objectMessages.lookup(object.url)).toEqual([
      { reader: null, endpoint: inboxEndpoint, messageId: message.messageId },
    ]);
  });

  test("replaying an old miss cannot retire a newly verified key", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));

    // The replacement was announced before its bytes reached storage.
    const early = {
      messageId: "early",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([early]));
    read.mockRejectedValueOnce(new GraffitiErrorNotFound());
    const missing = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(missing.entries).toEqual([]);

    const ready = { ...early, messageId: "ready" };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([ready]));
    const moved = await collectDiscovery(graffiti.continueDiscover(missing.cursor));
    expect(moved.entries).toEqual([{ object }]);

    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([early]));
    const replay = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(has).not.toHaveBeenCalled();
    expect(replay.entries.some((entry) => "tombstone" in entry)).toBe(false);
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
  });

  test("a resend cannot restore a missing key using cached bytes", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await graffiti.get(object.url, {});
    read.mockRejectedValue(new GraffitiErrorNotFound());
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);

    read.mockClear();
    const has = vi.spyOn(graffiti.buckets, "has");
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([message, { ...message, messageId: "resent" }]),
    );
    const scan = await collectDiscovery(graffiti.discover([channel], {}));
    expect(scan.entries).toEqual([]);
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    // Once forgotten, the key needs fresh bytes even on a replay.
    expect(read).toHaveBeenCalledWith(
      bucketEndpoint,
      "original",
      expect.objectContaining({ refresh: true }),
    );
    expect(has).not.toHaveBeenCalled();
  });

  test("a guest's 404 on a verified key invalidates the author's cached copy too", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await expect(graffiti.get(object.url, {}, { actor })).resolves.toEqual(object);
    read.mockRejectedValue(new GraffitiErrorNotFound());
    // The guest explicitly refreshes. A resend alone can reuse the download.
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    await expect(graffiti.get(object.url, {}, { actor })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("a missing unrelated key cannot delete an object", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const forged = {
      messageId: "forged",
      payload: inboxPayload(original.object, {
        key: "unrelated",
        size: original.bytes.length,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([forged]));
    read.mockRejectedValueOnce(new GraffitiErrorNotFound("Not here"));
    expect(
      (await collectDiscovery(graffiti.continueDiscover(first.cursor))).entries,
    ).toEqual([]);
    // The original key is still eligible for bucket cache reuse.
    read.mockClear();
    expect(await graffiti.get(original.object.url, {})).toEqual({
      ...original.object,
      channels: [],
    });
    expect(read).not.toHaveBeenCalled();
  });

  test("a pending replacement can verify after we observed the previous key disappear", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const rotated = {
      ...original.message,
      messageId: "rotated",
      payload: inboxPayload(original.object, {
        key: "rotated",
        size: original.bytes.byteLength,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([hint(original.message), rotated]),
    );
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      throw new TypeError("Offline");
    });
    const failed = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    // An unverified replacement cannot overrule an observed deletion.
    expect(failed.entries).toContainEqual({
      tombstone: true,
      object: original.object,
    });
    expect(failed.entries.some((entry) => entry.error)).toBe(true);
    expect(JSON.parse(failed.cursor).deletionHints).toEqual([]);
    clock.mockReturnValue(Date.now() + 1000);
    read.mockClear().mockResolvedValue(original.bytes);
    const retried = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(retried.entries).toEqual([{ object: original.object }]);
    expect(read).toHaveBeenCalledExactlyOnceWith(
      bucketEndpoint,
      "rotated",
      expect.objectContaining({ maxBytes: original.bytes.byteLength }),
    );
    expect(read.mock.lastCall?.[2]?.refresh).not.toBe(false);
    read.mockClear();
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated]));
    await expect(graffiti.get(original.object.url, {})).resolves.toEqual({
      ...original.object,
      channels: [],
    });
    expect(read).not.toHaveBeenCalled();
  });

  test("a replacement announced after deletion needs fresh proof from the author's bucket", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    const gone = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(gone.entries).toEqual([{ object, tombstone: true }]);

    const replacement = (key: string) => ({
      messageId: key,
      payload: inboxPayload(object, { key, size: bytes.length }),
    });
    // This URL is already known to be deleted. A miss can repeat the
    // tombstone, but it cannot make the replacement readable.
    read.mockRejectedValue(new GraffitiErrorNotFound());
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement("unrelated")]));
    const missing = await collectDiscovery(graffiti.continueDiscover(gone.cursor));
    for (const entry of missing.entries)
      expect(entry).toEqual({ object, tombstone: true });

    // A URL and an old cached value alone prove nothing about this key.
    read.mockResolvedValueOnce(new Uint8Array([0]));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement("forged")]));
    const invalid = await collectDiscovery(graffiti.continueDiscover(missing.cursor));
    expect(read).toHaveBeenLastCalledWith(
      bucketEndpoint,
      "forged",
      expect.objectContaining({ maxBytes: bytes.length }),
    );
    expect(read.mock.lastCall?.[2]?.refresh).not.toBe(false);
    expect(invalid.entries.filter((item) => "object" in item)).toEqual([]);
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );

    read.mockResolvedValueOnce(bytes);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement("new")]));
    const moved = await collectDiscovery(graffiti.continueDiscover(invalid.cursor));
    expect(moved.entries).toEqual([{ object }]);
    expect(read).toHaveBeenLastCalledWith(
      bucketEndpoint,
      "new",
      expect.objectContaining({ maxBytes: bytes.length }),
    );
    expect(read.mock.lastCall?.[2]?.refresh).not.toBe(false);
  });

  test("a false hint cannot delete an existing verified object", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(
      original.bytes,
    );
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    read.mockClear();
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(original.message)]));
    expect(
      (await collectDiscovery(graffiti.continueDiscover(initial.cursor))).entries,
    ).toEqual([]);
    expect(has).toHaveBeenCalledWith(bucketEndpoint, "original");
    expect(read).not.toHaveBeenCalled();
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual([
      { object: original.object },
    ]);
  });

  test("a DID outage leaves a hint pending until the bucket can be checked", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("recover");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    vi.mocked(graffiti.dids.resolve).mockRejectedValueOnce(
      new Error("DID unavailable"),
    );

    const failed = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(failed.entries).toEqual([
      { error: expect.any(Error), origin: inboxEndpoint },
    ]);
    expect(read).toHaveBeenCalledOnce();

    clock.mockReturnValue(Date.now() + 1000);
    const recovered = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(recovered.entries).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(await graffiti.get(object.url, {}, { refresh: true })).toMatchObject({
      url: object.url,
    });
  });

  test("a later deletion check can succeed when the same author’s DID becomes available", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const first = await graffiti.announcement("first");
    const second = await graffiti.announcement("second");
    serveMessages(graffiti, [first.message, second.message]);
    const read = mockBucketDownloads(graffiti.buckets).mockImplementation(
      async (_, key) => (key === "first" ? first.bytes : second.bytes),
    );
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    // The resolver is unavailable for the first check but recovers by the second.
    vi.mocked(graffiti.dids.resolve).mockRejectedValueOnce(
      new Error("DID unavailable"),
    );
    read.mockImplementation(async (_, key) => {
      if (key === "second") throw new GraffitiErrorNotFound("Deleted");
      return first.bytes;
    });
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([
        hint(first.message),
        { ...hint(second.message), messageId: "second-hint" },
      ]),
    );

    const failed = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(failed.entries).toHaveLength(2);
    expect(failed.entries).toContainEqual({
      error: expect.any(Error),
      origin: inboxEndpoint,
    });
    expect(failed.entries).toContainEqual({ object: second.object, tombstone: true });
    const waiting = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(JSON.parse(waiting.cursor).deletionHints).toMatchObject([
      { url: first.object.url },
    ]);
    expect(read).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(Date.now() + 1000);
    const recovered = await collectDiscovery(graffiti.continueDiscover(waiting.cursor));
    expect(recovered.entries).toEqual([]);
    expect(JSON.parse(recovered.cursor).deletionHints).toEqual([]);
    expect(read).toHaveBeenCalledTimes(4);
  });

  test("an unavailable bucket cannot retire a verified key", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("available");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const failure = new Error("Bucket unavailable");
    read.mockRejectedValueOnce(failure);
    const failed = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(failed.entries).toEqual([{ error: failure, origin: inboxEndpoint }]);
    expect(JSON.parse(failed.cursor).deletionHints).toHaveLength(1);
    expect((await graffiti.get(object.url, {})).value).toEqual(object.value);
    expect(read).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(Date.now() + 1000);
    const recovered = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(recovered.entries).toEqual([]);
    expect(JSON.parse(recovered.cursor).deletionHints).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("a smaller budget still distinguishes a large object from a deleted one", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, recordBytes } = await graffiti.prepareForStorage<{}>(
      { value: { text: "x".repeat(64 * 1024) }, channels: [channel] },
      actor,
    );
    const message = {
      messageId: "large",
      pinnedByMe: false,
      payload: inboxPayload(object, {
        key: "key",
        size: recordBytes.byteLength,
      }),
    };
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(recordBytes);
    const first = await collectDiscovery(
      graffiti.discover([channel], {}, { maxSize: Infinity }),
    );
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    read.mockClear();
    const small = { maxSize: 256 };
    const next = await collectDiscovery(graffiti.continueDiscover(first.cursor, small));
    expect(has).toHaveBeenCalledWith(bucketEndpoint, "key");
    expect(read).not.toHaveBeenCalled();
    expect(next.entries).toEqual([]);
    expect((await graffiti.get(object.url, {})).url).toBe(object.url);

    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([{ ...hint(message), messageId: "second-hint" }]),
    );
    has.mockResolvedValue(false);
    read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
    const last = await collectDiscovery(graffiti.continueDiscover(next.cursor, small));
    expect(last.entries).toEqual([]);
    await expect(graffiti.get(object.url, {})).rejects.toThrow(GraffitiErrorNotFound);
  });

  test("an unrelated inbox failure does not block a confirmed deletion", async () => {
    const otherInbox = "https://example.test/other-inbox";
    const graffiti = new ValidationGraffiti([inboxEndpoint, otherInbox]);
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    graffiti.inboxes.query.mockImplementation(() => inboxStream([original.message]));
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockImplementation((endpoint) => {
      if (endpoint === otherInbox) throw new TypeError("Offline");
      return inboxStream([hint(original.message)]);
    });
    read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    const next = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(next.entries).toContainEqual({
      tombstone: true,
      object: original.object,
    });
    expect(next.entries.some((entry) => entry.error)).toBe(true);
    expect(JSON.parse(next.cursor).deletionHints).toEqual([]);
  });

  test("retries a failed deletion check and emits the verified original, not the hint payload", async () => {
    const caches = mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([hint(original.message)], "after-hint"),
    );
    read.mockRejectedValueOnce(new TypeError("Offline"));
    const failed = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(failed.entries).toEqual([
      { error: expect.any(Error), origin: inboxEndpoint },
    ]);
    // Inbox progress is committed; only the failed URL check remains pending.
    expect(JSON.parse(failed.cursor).inboxCursors).not.toEqual(
      JSON.parse(initial.cursor).inboxCursors,
    );
    expect(JSON.parse(failed.cursor).deletionHints).toHaveLength(1);
    // Neither an empty poll nor a repeated hint should recheck the cache
    // or report another error before the retry is due.
    const attempts = read.mock.calls.length;
    const lookup = vi.spyOn(graffiti.objectStorageKeys, "lookup");
    const idle = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(idle.entries).toEqual([]);
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([{ ...hint(original.message), messageId: "repeat" }]),
    );
    const repeated = await collectDiscovery(graffiti.continueDiscover(idle.cursor));
    expect(repeated.entries).toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(attempts);
    clock.mockReturnValue(Date.now() + 1000);

    read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
    const deleted = await collectDiscovery(graffiti.continueDiscover(repeated.cursor));
    expect(deleted.entries).toEqual([{ tombstone: true, object: original.object }]);
    // A fresh scan has no object to retract.
    graffiti.inboxes.getMessage.mockClear();
    expect(
      (await collectDiscovery(graffiti.discover([channel], {}, { refresh: false })))
        .entries,
    ).toEqual([]);
    expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();
    // Losing evidence while a check is pending must expire the cursor,
    // not silently discard the deletion that this consumer still needs.
    caches("object-storage-keys").entries.clear();
    await expect(
      collectDiscovery(graffiti.continueDiscover(failed.cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("uses a matching original when an earlier verified copy omits channels", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    const maskedObject = { ...original.object, channels: [] };
    const masked = {
      messageId: "masked",
      pinnedByMe: false,
      payload: inboxPayload(maskedObject, {
        key: "original",
        size: original.bytes.byteLength,
      }),
    };
    // Learn a masked copy first, as a shared inbox would provide.
    serveMessages(graffiti, [masked]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    await collectDiscovery(graffiti.discover([channel], {}));

    // A later query matches the full author copy, but not the masked copy.
    const schema = {
      properties: { channels: { contains: { const: channel } } },
    } as const;
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([original.message]));
    const first = await collectDiscovery(graffiti.discover([channel], schema));
    expect(first.entries).toEqual([{ object: original.object }]);

    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(original.message)]));
    read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    const deleted = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    // The earlier masked copy must not suppress this query's tombstone.
    expect(deleted.entries).toEqual([{ tombstone: true, object: original.object }]);
  });

  test("a missing key during backoff is reported when the retry is due", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));

    // The hint could not be checked. A later poll will retry it.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockRejectedValue(new Error("Offline"));
    const failed = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(has).toHaveBeenCalledOnce();

    // A different missing key cannot force another probe or retire the object.
    read.mockRejectedValue(new GraffitiErrorNotFound());
    const other = {
      messageId: "other",
      payload: inboxPayload(object, { key: "other", size: bytes.length }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([other]));
    const waiting = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(has).toHaveBeenCalledOnce();
    expect(waiting.entries).toEqual([]);
    expect(JSON.parse(waiting.cursor).deletionHints).toEqual(
      JSON.parse(failed.cursor).deletionHints,
    );

    // A resend can use the cached bytes while the deletion check is waiting.
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([{ ...message, messageId: "another-copy" }]),
    );
    const replay = await collectDiscovery(graffiti.continueDiscover(waiting.cursor));
    expect(replay.entries).toEqual([{ object }]);
    expect(JSON.parse(replay.cursor).deletionHints).toEqual(
      JSON.parse(failed.cursor).deletionHints,
    );

    // Forget the missing key now, but wait for the scheduled deletion check.
    vi.mocked(graffiti.buckets.get).mockRejectedValueOnce(new GraffitiErrorNotFound());
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message]));
    const early = await collectDiscovery(graffiti.continueDiscover(replay.cursor));
    expect(early.entries).toEqual([]);

    clock.mockReturnValue(Date.now() + 1000);
    const deleted = await collectDiscovery(graffiti.continueDiscover(early.cursor));
    expect(deleted.entries).toEqual([{ object, tombstone: true }]);
    expect(has).toHaveBeenCalledOnce();
    expect(JSON.parse(deleted.cursor).deletionHints).toEqual([]);
  });

  test("a hint from another inbox waits for the first verification of the object", async () => {
    const otherInbox = "https://example.test/other-inbox";
    const graffiti = new ValidationGraffiti([inboxEndpoint, otherInbox]);
    const post = await graffiti.announcement("post");
    const other = await graffiti.announcement("other");
    serveMessages(graffiti, []);

    // The post was deleted while its original bytes were still in flight.
    const started = Promise.withResolvers<void>();
    const download = Promise.withResolvers<Uint8Array>();
    mockBucketDownloads(graffiti.buckets).mockImplementation(async (_, key) => {
      if (key === "other") return other.bytes;
      started.resolve();
      return download.promise;
    });
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    async function* secondInbox() {
      await started.promise;
      yield hint(post.message);
      yield other.message;
      return { cursor: "done" };
    }
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      endpoint === inboxEndpoint ? inboxStream([post.message]) : secondInbox(),
    );

    const stream = graffiti.discover([channel], {});
    try {
      expect((await stream.next()).value).toEqual({ object: other.object });
    } finally {
      download.resolve(post.bytes);
    }
    expect((await collectDiscovery(stream)).entries).toEqual([
      { object: post.object },
      { object: post.object, tombstone: true },
    ]);
  });

  test("a replay during a deletion check cannot restore the post from cached bytes", async () => {
    const graffiti = new ValidationGraffiti();
    const post = await graffiti.announcement("post");
    const other = await graffiti.announcement("other");
    serveMessages(graffiti, [post.message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(post.bytes);
    const { cursor } = await collectDiscovery(graffiti.discover([channel], {}));

    const checking = Promise.withResolvers<void>();
    const present = Promise.withResolvers<boolean>();
    vi.spyOn(graffiti.buckets, "has").mockImplementation(async () => {
      checking.resolve();
      return present.promise;
    });
    read.mockImplementation(async (_, key) => {
      if (key === "other") return other.bytes;
      throw new GraffitiErrorNotFound();
    });
    async function* arrivals() {
      yield hint(post.message);
      await checking.promise;
      yield { ...post.message, messageId: "replay" };
      yield other.message;
      return { cursor: "done" };
    }
    graffiti.inboxes.query.mockReturnValueOnce(arrivals());

    const stream = graffiti.continueDiscover(cursor);
    try {
      expect((await stream.next()).value).toEqual({ object: other.object });
    } finally {
      present.resolve(false);
    }
    expect((await collectDiscovery(stream)).entries).toEqual([
      { object: post.object, tombstone: true },
    ]);
  });

  test("checks independent URLs concurrently and reports each deletion once", async () => {
    const graffiti = new ValidationGraffiti();
    const [first, second] = await Promise.all([
      graffiti.announcement("first"),
      graffiti.announcement("second"),
    ]);
    serveMessages(graffiti, [first.message, second.message]);
    mockBucketDownloads(graffiti.buckets).mockImplementation(
      async (_, key) => (key === "first" ? first : second).bytes,
    );
    const { cursor } = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([
        hint(first.message),
        { ...hint(first.message), messageId: "repeat" },
        { ...hint(second.message), messageId: "other" },
      ]),
    );

    const release = Promise.withResolvers<boolean>();
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockImplementation(async (_, key) =>
        key === "first" ? release.promise : false,
      );
    const stream = graffiti.continueDiscover(cursor);
    try {
      expect((await stream.next()).value).toEqual({
        object: second.object,
        tombstone: true,
      });
    } finally {
      release.resolve(false);
    }
    const { entries } = await collectDiscovery(stream);
    expect(entries).toEqual([{ object: first.object, tombstone: true }]);
    expect(has).toHaveBeenCalledTimes(2);
  });

  test("bounds deletion retries without replaying healthy announcements", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const originals = await Promise.all(
      Array.from({ length: 34 }, (_, i) => graffiti.announcement(`object-${i}`)),
    );
    serveMessages(
      graffiti,
      originals.map((original) => original.message),
    );
    const read = mockBucketDownloads(graffiti.services.buckets).mockImplementation(
      async (_endpoint, key) =>
        originals.find((original) => original.message.messageId === key)!.bytes,
    );
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream(
        originals.map(({ message }) => ({
          ...hint(message),
          messageId: `hint-${message.messageId}`,
        })),
      ),
    );
    read.mockRejectedValue(new TypeError("Offline"));
    const failed = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(JSON.parse(failed.cursor).deletionHints).toHaveLength(34);
    read.mockClear();
    clock.mockReturnValue(Date.now() + 1000);
    const retry = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(read).toHaveBeenCalledTimes(32);
    expect(retry.entries).toHaveLength(32);
    expect(retry.entries.every((entry) => entry.error)).toBe(true);
    // Only the two checks that didn't fit in the first poll are still due.
    read.mockClear();
    const rest = await collectDiscovery(graffiti.continueDiscover(retry.cursor));
    expect(read).toHaveBeenCalledTimes(2);
    expect(rest.entries).toHaveLength(2);
  });

  test.each(["discover", "get"])(
    "replaying an old key during rotation keeps the replacement usable (%s)",
    async (operation) => {
      const graffiti = new ValidationGraffiti();
      const { message, object, bytes } = await graffiti.announcement("old");
      const replacement = {
        messageId: "new",
        payload: inboxPayload(object, { key: "new", size: bytes.length }),
      };
      serveMessages(graffiti, [message]);
      mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      const first = await collectDiscovery(graffiti.discover([channel], {}));
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
      const rotated = await collectDiscovery(graffiti.continueDiscover(first.cursor));

      // Both keys still work. A fresh query sees both announcements again.
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message, replacement]));
      if (operation === "get") await graffiti.get(object.url, {}, { refresh: true });
      else await collectDiscovery(graffiti.discover([channel], {}));

      // The old key has since been retired. A hint must check the new key.
      const has = vi
        .spyOn(graffiti.buckets, "has")
        .mockImplementation(async (_, key) => key === "new");
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
      const next = await collectDiscovery(graffiti.continueDiscover(rotated.cursor));
      expect(next.entries).toEqual([]);
      expect(has).toHaveBeenCalledWith(bucketEndpoint, "new");
    },
  );

  test.each(["delete", "refresh"])(
    "%s cannot leave a stale cached key readable after a rotation",
    async (operation) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("old");
      serveMessages(graffiti, [message]);
      mockSession(graffiti);
      const session = { actor };
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      await graffiti.get(object.url, {}, session);

      // The inbox now returns only the new key. Both keys have cached bytes.
      const replacement = {
        messageId: "replacement",
        payload: inboxPayload(object, { key: "new", size: bytes.length }),
      };
      graffiti.inboxes.query.mockImplementation(() => inboxStream([replacement]));
      const refresh = () => graffiti.get(object.url, {}, { session, refresh: true });
      await refresh();
      vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
      read.mockImplementation(async (_, key) => {
        if (operation === "delete" && key === "new") return bytes;
        throw new GraffitiErrorNotFound();
      });
      if (operation === "delete") {
        const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
        vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
        await expect(graffiti.delete(object.url, session)).resolves.toEqual(object);
        expect(remove.mock.calls.map(([, key]) => key).sort()).toEqual(["new", "old"]);
        read.mockRejectedValue(new GraffitiErrorNotFound());
      } else {
        await expect(refresh()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      }
      await expect(graffiti.get(object.url, {}, session)).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
    },
  );

  test("after a miss, stale cached copies do not stop a URL lookup finding a replacement", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("first");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const rotated = (key: string) => ({
      messageId: key,
      payload: inboxPayload(object, { key, size: bytes.length }),
    });
    const visible = await graffiti.get(object.url, {});
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated("second")]));
    await graffiti.get(object.url, {}, { refresh: true });

    // The second key is missing. The bucket still has cached bytes for the
    // first one, but the only live location is in a new announcement.
    vi.mocked(graffiti.buckets.get).mockRejectedValueOnce(new GraffitiErrorNotFound());
    vi.spyOn(graffiti.buckets, "has").mockImplementation(
      async (_, key) => key === "third",
    );
    read.mockImplementation(async (_, key) => {
      if (key === "third") return bytes;
      throw new GraffitiErrorNotFound();
    });
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated("second")]));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated("third")]));
    await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
  });

  test("a deletion hint in the first inbox cannot hide a replacement in the next", async () => {
    const second = "https://example.test/second";
    const graffiti = new ValidationGraffiti([inboxEndpoint, second]);
    const { object, message, bytes } = await graffiti.announcement("old");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const visible = await graffiti.get(object.url, {});

    // The first inbox still has the old announcement and we have its bytes
    // cached. Only the second inbox knows about the new key.
    const replacement = {
      messageId: "replacement",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream(endpoint === second ? [replacement] : [message, hint(message)]),
    );
    vi.spyOn(graffiti.buckets, "has").mockImplementation(
      async (_, key) => key === "new",
    );
    read.mockImplementation(async (_, key) => {
      if (key === "new") return bytes;
      throw new GraffitiErrorNotFound();
    });

    await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
    expect(read).toHaveBeenCalledWith(bucketEndpoint, "new", expect.anything());
  });

  test("after a 404, a cached copy in the next inbox cannot hide a live replacement", async () => {
    const second = "https://example.test/second";
    const third = "https://example.test/third";
    const graffiti = new ValidationGraffiti([inboxEndpoint, second, third]);
    const { object, message, bytes } = await graffiti.announcement("first");
    const copy = (key: string) => ({
      messageId: key,
      payload: inboxPayload(object, { key, size: bytes.length }),
    });

    serveMessages(graffiti, [message, copy("second")]);
    const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
    // Both keys were originally verified by a signed-in reader.
    // The guest has no message of their own to check for deletion.
    mockSession(graffiti);
    await graffiti.get(object.url, {}, { session: { actor } });

    // Both keys are gone, but the bucket still has cached bytes for the
    // second one. Only the third inbox knows about the replacement.
    graffiti.inboxes.query.mockImplementation((endpoint) => {
      if (endpoint === inboxEndpoint) return inboxStream([message]);
      if (endpoint === second) return inboxStream([copy("second")]);
      return inboxStream([copy("third")]);
    });
    read.mockImplementation(async (_, key, options) => {
      if (key === "third" || (key === "second" && options?.refresh === false))
        return bytes;
      throw new GraffitiErrorNotFound();
    });
    vi.spyOn(graffiti.buckets, "has").mockImplementation(
      async (_, key) => key === "third",
    );
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
    expect(read).toHaveBeenCalledWith(bucketEndpoint, "third", expect.anything());
  });

  test.each(["hint", "miss", "both"])(
    "a deletion is confirmed when both keys from a rotation are gone (%s)",
    async (evidence) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("old");
      serveMessages(graffiti, [message]);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      const first = await collectDiscovery(graffiti.discover([channel], {}));
      const replacement = {
        messageId: "replacement",
        payload: inboxPayload(object, { key: "new", size: bytes.length }),
      };
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
      const rotated = await collectDiscovery(graffiti.continueDiscover(first.cursor));

      const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
      read.mockRejectedValue(new GraffitiErrorNotFound());
      if (evidence !== "hint")
        vi.mocked(graffiti.buckets.get).mockRejectedValueOnce(
          new GraffitiErrorNotFound(),
        );
      graffiti.inboxes.query.mockReturnValueOnce(
        inboxStream([
          ...(evidence === "hint" ? [] : [replacement]),
          ...(evidence === "miss" ? [] : [hint(message)]),
        ]),
      );
      const deleted = await collectDiscovery(graffiti.continueDiscover(rotated.cursor));
      expect(deleted.entries).toEqual([{ object, tombstone: true }]);
      expect(has).toHaveBeenCalledWith(bucketEndpoint, "old");
      await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
    },
  );

  test("a live key still counts when the query filters out the object", async () => {
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const { cursor } = await collectDiscovery(graffiti.discover([channel], {}));
    const replacement = {
      messageId: "new",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    await collectDiscovery(graffiti.continueDiscover(cursor));

    // The new key disappeared, but the original still works.
    vi.spyOn(graffiti.buckets, "has").mockImplementation(
      async (_, key) => key === "original",
    );
    read.mockImplementation(async (_, key) => {
      if (key !== "original") throw new GraffitiErrorNotFound();
      return bytes;
    });
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message), message]));
    const filtered = await collectDiscovery(
      graffiti.discover([channel], { properties: { value: { required: ["absent"] } } }),
    );
    expect(filtered.entries).toEqual([]);

    // When the inbox returns the original, its verified bytes can be reused.
    read.mockClear();
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
    expect(read).not.toHaveBeenCalled();
  });

  test("a rotated key restores the live object after an early deletion hint", async () => {
    // Include the persisted outbox in the stream. It must let the new key through.
    mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const rotated: InboxMessage = {
      ...original.message,
      messageId: "rotated",
      payload: inboxPayload(original.object, {
        key: "rotated",
        size: original.bytes.byteLength,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([hint(original.message), rotated]),
    );
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      return original.bytes;
    });
    const moved = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    // The hint arrives first. The new key restores the object at the same URL.
    expect(moved.entries).toEqual([
      { object: original.object, tombstone: true },
      { object: original.object },
    ]);
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([original.message, hint(original.message), rotated]),
    );
    expect(
      (await collectDiscovery(graffiti.discover([channel], {}, { refresh: false })))
        .entries,
    ).toEqual([{ object: original.object }]);
  });

  test.each([false, true])(
    "refresh keeps a live rotated key when the old key is gone (reverse order: %s)",
    async (reverse) => {
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement("original");
      const rotated = {
        ...original.message,
        messageId: "rotated",
        payload: inboxPayload(original.object, {
          key: "rotated",
          size: original.bytes.byteLength,
        }),
      };
      serveMessages(
        graffiti,
        reverse ? [rotated, original.message] : [original.message, rotated],
      );
      const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
        original.bytes,
      );
      await graffiti.get<{}>(original.object.url, {});

      // Both announcements were verified. Only the old key disappears, with
      // no deletion hint. Its 404 must not hide the still-available copy.
      read.mockImplementation(async (_endpoint, key) => {
        if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
        return original.bytes;
      });
      const has = vi.spyOn(graffiti.buckets, "has");
      read.mockClear();
      const visible = { ...original.object, channels: [] };
      expect(
        await graffiti.get<{}>(original.object.url, {}, { refresh: true }),
      ).toEqual(visible);
      // A fresh read of the surviving copy is already proof it still exists.
      expect(has).not.toHaveBeenCalled();
      expect(read.mock.calls.filter(([, key]) => key === "rotated")).toHaveLength(1);
      expect(await graffiti.get<{}>(original.object.url, {})).toEqual(visible);
    },
  );

  test.each(["404", "a temporary failure"])(
    "get checks the inbox for a rotated key after a cached lookup returns %s",
    async (failure) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("old");
      serveMessages(graffiti, [message]);
      // The bucket need not retain downloads between reads.
      const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
      const visible = await graffiti.get(object.url, {});

      const replacement = {
        messageId: "replacement",
        payload: inboxPayload(object, { key: "new", size: bytes.length }),
      };
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message, replacement]));
      read.mockImplementation(async (_, key) => {
        if (key !== "new")
          throw failure === "404"
            ? new GraffitiErrorNotFound()
            : new TypeError("Offline");
        return bytes;
      });

      await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
      graffiti.inboxes.query.mockImplementation(() => inboxStream([replacement]));
      await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
      expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();
    },
  );

  test("a refresh can confirm deletion when only the hint remains in the inbox", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await graffiti.get(object.url, {});

    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    read.mockRejectedValue(new GraffitiErrorNotFound());
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    // The old message can reappear. Its cached bytes don't establish
    // that the key still exists.
    read.mockClear();
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(read).toHaveBeenCalledWith(
      bucketEndpoint,
      "original",
      expect.objectContaining({ refresh: true }),
    );
  });

  test("a refresh can verify a surviving key without using a saved message for get", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("live");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const publicView = await graffiti.get(object.url, {});
    const newer = {
      messageId: "newer",
      payload: inboxPayload(object, { key: "gone", size: bytes.length }),
    };
    graffiti.inboxes.query.mockImplementation(() => inboxStream([newer]));
    const refresh = () => graffiti.get(object.url, {}, { refresh: true });
    await refresh();

    // An inbox can replay a prior result along with a missing key.
    read.mockClear().mockImplementation(async (_, key) => {
      if (key === "gone") throw new GraffitiErrorNotFound();
      return bytes;
    });
    graffiti.inboxes.query.mockImplementation(() => inboxStream([message, newer]));
    await expect(refresh()).resolves.toEqual(publicView);
    expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(
      bucketEndpoint,
      "live",
      expect.objectContaining({ refresh: true }),
    );
    read.mockClear();
    await expect(graffiti.get(object.url, {})).resolves.toEqual(publicView);
    // Only the forgotten key needs a new download.
    expect(read).not.toHaveBeenCalledWith(bucketEndpoint, "live", expect.anything());
  });

  test("a refresh invalidates a missing key even when the original message was evicted", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await graffiti.get(object.url, {});
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    graffiti.inboxes.getMessage.mockResolvedValueOnce(undefined);
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    read.mockRejectedValue(new GraffitiErrorNotFound());
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    // Even if the original message becomes available again, cached bytes
    // cannot establish that the deleted key is live.
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("a live older key rules out deletion without downloading the record", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const replacement = {
      messageId: "replacement",
      payload: inboxPayload(object, { key: "replacement", size: bytes.byteLength }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    const second = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockImplementation(async (_, key) => key === "original");
    read.mockClear();
    const result = await collectDiscovery(graffiti.continueDiscover(second.cursor));
    expect(result.entries).toEqual([]);
    expect(has).toHaveBeenCalledWith(bucketEndpoint, "replacement");
    expect(has).toHaveBeenCalledWith(bucketEndpoint, "original");
    expect(read).not.toHaveBeenCalled();
  });

  test.each(["discover", "get"])(
    "a deletion hint cannot trigger an oversized fallback download (%s)",
    async (method) => {
      const graffiti = new ValidationGraffiti();
      const { object, recordBytes } = await graffiti.prepareForStorage<{}>(
        {
          channels: [channel],
          value: { data: new Blob([new Uint8Array(1024 * 1024)]) },
        },
        actor,
      );
      const original = {
        messageId: "original",
        payload: inboxPayload(object, { key: "original", size: recordBytes.length }),
      };
      const replacement = {
        messageId: "replacement",
        payload: inboxPayload(object, { key: "replacement", size: recordBytes.length }),
      };
      serveMessages(graffiti, [original]);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(recordBytes);
      const first = await collectDiscovery(
        graffiti.discover([channel], {}, { maxSize: Infinity }),
      );
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
      const second = await collectDiscovery(
        graffiti.continueDiscover(first.cursor, { maxSize: Infinity }),
      );
      vi.spyOn(graffiti.buckets, "has").mockImplementation(
        async (_, key) => key === "original",
      );
      read.mockClear().mockImplementation(async (_, key) => {
        if (key === "original") return recordBytes;
        throw new GraffitiErrorNotFound();
      });
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(original)]));
      if (method === "discover") {
        const result = await collectDiscovery(
          graffiti.continueDiscover(second.cursor, { maxSize: 256 }),
        );
        expect(result.entries).toEqual([]);
      } else {
        await expect(
          graffiti.get(object.url, {}, { maxSize: 256, refresh: true }),
        ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      }
      expect(read).not.toHaveBeenCalled();
      // The original is still live. A larger read can retrieve it when
      // its announcement is available again.
      graffiti.inboxes.query.mockReturnValueOnce(
        inboxStream([hint(original), original]),
      );
      expect(
        (await graffiti.get(object.url, {}, { maxSize: Infinity, refresh: true })).url,
      ).toBe(object.url);
    },
  );

  test("rotation still works when the replacement announcement arrived first", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("old");
    const replacement = {
      messageId: "replacement",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    serveMessages(graffiti, [message, replacement]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const refresh = () => graffiti.get(object.url, {}, { refresh: true });

    // Both keys work during the overlap. The client happens to see the old key last.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    const visible = await refresh();
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message]));
    await refresh();

    // A hint can prompt a check of both keys. It cannot supply the
    // reader's announcement, even when the replacement still exists.
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockImplementation(async (_, key) => key === "new");
    read.mockImplementation(async (_, key) => {
      if (key === "old") throw new GraffitiErrorNotFound();
      return bytes;
    });
    read.mockClear();
    await expect(refresh()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(has).toHaveBeenCalledWith(bucketEndpoint, "old");
    expect(has).toHaveBeenCalledWith(bucketEndpoint, "new");
    expect(read).not.toHaveBeenCalled();

    // When both announcements reappear, the old key is still gone.
    await expect(refresh()).resolves.toEqual(visible);
    expect(read).toHaveBeenCalledWith(
      bucketEndpoint,
      "new",
      expect.objectContaining({ refresh: true }),
    );
    read.mockClear();
    await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
    expect(read.mock.calls.some(([, key]) => key === "new")).toBe(false);
  });

  test("a URL refresh can find the replacement in a later inbox", async () => {
    const other = "https://example.test/other";
    const graffiti = new ValidationGraffiti([inboxEndpoint, other]);
    const { object, message, bytes } = await graffiti.announcement("old");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const visible = await graffiti.get(object.url, {});
    const replacement = {
      ...message,
      messageId: "replacement",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream([endpoint === other ? replacement : message]),
    );
    read.mockImplementation(async (_, key) => {
      if (key === "old") throw new GraffitiErrorNotFound();
      return bytes;
    });
    await expect(graffiti.get(object.url, {}, { refresh: true })).resolves.toEqual(
      visible,
    );
    read.mockClear();
    await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
    // The stale announcement can cost a lookup, but the live copy can use cached bytes.
    expect(read.mock.calls.some(([, key]) => key === "new")).toBe(false);
  });

  test("a 404 for an object we never verified needs neither a retry nor a tombstone", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(
      new GraffitiErrorNotFound("Deleted"),
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([]);
    expect(JSON.parse(first.cursor).pendingPostReads).toEqual({});
    clock.mockReturnValue(Date.now() + 60 * 60 * 1000);
    expect(
      (await collectDiscovery(graffiti.continueDiscover(first.cursor))).entries,
    ).toEqual([]);
    expect(read).toHaveBeenCalledOnce();

    // A fresh lookup can find an upload that was unavailable on the first read.
    read.mockResolvedValue(original.bytes);
    await expect(
      graffiti.get(original.object.url, {}, { refresh: true }),
    ).resolves.toEqual({
      ...original.object,
      channels: [],
    });
  });

  test("invented keys and hints cannot expire a cursor or request old message bodies", async () => {
    const graffiti = new ValidationGraffiti();
    const post = await graffiti.announcement("original");
    const unseen = await graffiti.announcement("unseen");
    const next = await graffiti.announcement("next");
    serveMessages(graffiti, [post.message]);
    mockBucketDownloads(graffiti.buckets).mockImplementation(async (_, key) => {
      if (key === "original") return post.bytes;
      if (key === "next") return next.bytes;
      throw new GraffitiErrorNotFound();
    });
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const fake = {
      messageId: "forged",
      payload: inboxPayload(post.object, { key: "invented", size: post.bytes.length }),
    };
    graffiti.inboxes.getMessage.mockResolvedValue(undefined);
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([
        fake,
        hint(unseen.message),
        { ...hint(post.message), messageId: "false-hint" },
        next.message,
      ]),
    );
    const result = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(result.entries).toEqual([{ object: next.object }]);
    expect(graffiti.inboxes.getMessage).not.toHaveBeenCalled();
    expect(
      (await collectDiscovery(graffiti.continueDiscover(result.cursor))).entries,
    ).toEqual([]);
  });

  test("each cursor can retract a post when two bucket reads observe its loss together", async () => {
    const graffiti = new ValidationGraffiti();
    const post = await graffiti.announcement("original");
    serveMessages(graffiti, [post.message]);
    const bucket = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(post.bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const second = await collectDiscovery(
      graffiti.discover([channel], { required: ["value"] }),
    );
    const waiting = Promise.withResolvers<void>();
    let reads = 0;
    async function miss(): Promise<never> {
      if (++reads === 2) waiting.resolve();
      await waiting.promise;
      throw new GraffitiErrorNotFound();
    }
    bucket.mockImplementationOnce(miss).mockImplementationOnce(miss);
    graffiti.inboxes.query.mockImplementation(() =>
      inboxStream([{ ...post.message, messageId: "resend" }]),
    );
    const results = await Promise.all(
      [first, second].map(({ cursor }) =>
        collectDiscovery(graffiti.continueDiscover(cursor)),
      ),
    );
    for (const result of results)
      expect(result.entries).toEqual([{ object: post.object, tombstone: true }]);
  });

  test("a late 404 cannot retract a post first verified while the read was in flight", async () => {
    const reader = new ValidationGraffiti();
    const { object, message, bytes } = await reader.announcement("post");
    serveMessages(reader, []);
    const { cursor } = await collectDiscovery(reader.discover([channel], {}));

    reader.inboxes.query.mockImplementation(() => inboxStream([message]));
    vi.spyOn(reader.buckets, "has").mockResolvedValue(true);
    vi.spyOn(reader.buckets, "get")
      .mockResolvedValue(bytes)
      .mockImplementationOnce(async () => {
        // The upload finishes and another discovery verifies it before
        // the first request's 404 arrives.
        const second = await collectDiscovery(reader.discover([channel], {}));
        expect(second.entries).toEqual([{ object }]);
        throw new GraffitiErrorNotFound();
      });

    const first = await collectDiscovery(reader.continueDiscover(cursor));
    expect(first.entries).toEqual([]);
    await expect(reader.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
  });

  test("a late read of a deleted key returns a tombstone", async () => {
    const reader = new ValidationGraffiti();
    const { object, message, bytes } = await reader.announcement("original");
    serveMessages(reader, [message]);
    const download = mockBucketDownloads(reader.buckets).mockResolvedValue(bytes);
    const { cursor } = await collectDiscovery(reader.discover([channel], {}));

    // A replay is still reading the original bytes when a refresh finds them gone.
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Uint8Array>();
    reader.inboxes.query.mockReturnValueOnce(inboxStream([message]));
    vi.mocked(reader.buckets.get).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const replay = collectDiscovery(reader.continueDiscover(cursor));
    await started.promise;
    try {
      download.mockRejectedValue(new GraffitiErrorNotFound());
      await expect(
        reader.get(object.url, {}, { refresh: true }),
      ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    } finally {
      pending.resolve(bytes);
    }

    expect((await replay).entries).toEqual([{ object, tombstone: true }]);
  });

  test.each(["present", "offline", "deleted during the read"])(
    "a read of a replacement can finish while the old key is removed (%s)",
    async (replacementState) => {
      mockCacheStorage();
      const reader = new ValidationGraffiti();
      const { object, message, bytes } = await reader.announcement("old");
      serveMessages(reader, [message]);
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<Uint8Array>();
      const read = mockBucketDownloads(reader.buckets).mockResolvedValue(bytes);
      const initial = await collectDiscovery(reader.discover([channel], {}));

      const replacement = {
        messageId: "replacement",
        payload: inboxPayload(object, { key: "new", size: bytes.byteLength }),
      };
      reader.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
      read.mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
      const rotated = collectDiscovery(reader.continueDiscover(initial.cursor));
      await started.promise;
      if (replacementState === "offline")
        read.mockRejectedValueOnce(new Error("Offline"));
      if (replacementState === "deleted during the read") {
        // This time the new key is also removed before our download finishes.
        await reader.objectStorageKeys.forget(object.url, "new");
        read.mockRejectedValue(new GraffitiErrorNotFound());
      }

      try {
        // Another tab sees only the old announcement and learns its key is gone.
        const other = new ValidationGraffiti();
        serveMessages(other, [message]);
        mockBucketDownloads(other.buckets).mockRejectedValue(
          new GraffitiErrorNotFound(),
        );
        await expect(
          other.get(object.url, {}, { refresh: true }),
        ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      } finally {
        pending.resolve(bytes);
      }

      const result = await rotated;
      if (replacementState === "deleted during the read") {
        expect(result.entries).toEqual([{ object, tombstone: true }]);
        expect((await reader.objectStorageKeys.lookup(object.url)).keys).toEqual([]);
        return;
      }
      // We already downloaded the new record. No need to download it again.
      expect(read.mock.calls.filter(([, key]) => key === "new")).toHaveLength(1);
      expect(result.entries).toEqual([{ object }]);
      expect((await reader.objectStorageKeys.lookup(object.url)).keys).toEqual(["new"]);
    },
  );

  test("keeps a new key verified by another discovery while a deletion check waits", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const rotated: InboxMessage = {
      ...original.message,
      messageId: "rotated",
      payload: inboxPayload(original.object, {
        key: "rotated",
        size: original.bytes.byteLength,
      }),
    };

    // One discovery starts checking the old key. A different query learns
    // and verifies the replacement while that storage response is pending.
    let finishOldRead!: () => void;
    read.mockImplementation(async (_endpoint, key) =>
      key === "rotated"
        ? original.bytes
        : new Promise<Uint8Array>((_resolve, reject) => {
            finishOldRead = () => reject(new GraffitiErrorNotFound("Old key gone"));
          }),
    );
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(original.message)]));
    const checking = collectDiscovery(graffiti.continueDiscover(initial.cursor));
    await vi.waitFor(() => expect(finishOldRead).toBeDefined());
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([rotated]));
    expect(
      (
        await collectDiscovery(
          graffiti.discover<{}>([channel], { required: ["value"] }),
        )
      ).entries,
    ).toEqual([{ object: original.object }]);

    // The old 404 is authoritative for its key, but cannot remove the live URL.
    finishOldRead();
    expect((await checking).entries).toEqual([]);
  });

  test("a deletion can reach the reader before another inbox supplies a new key", async () => {
    const otherInbox = "https://example.test/other-inbox";
    const graffiti = new ValidationGraffiti([inboxEndpoint, otherInbox]);
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const { cursor } = await collectDiscovery(graffiti.discover([channel], {}));

    // The original key is gone. The other inbox hasn't answered yet.
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    const release = Promise.withResolvers<void>();
    async function* slowInbox() {
      await release.promise;
      yield {
        messageId: "rotated",
        payload: inboxPayload(object, { key: "rotated", size: bytes.byteLength }),
      };
      return { cursor: "done" };
    }
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      endpoint === inboxEndpoint ? inboxStream([hint(message)]) : slowInbox(),
    );

    const stream = graffiti.continueDiscover(cursor);
    try {
      expect((await stream.next()).value).toEqual({ object, tombstone: true });
    } finally {
      release.resolve();
    }
    expect((await collectDiscovery(stream)).entries).toEqual([{ object }]);
  });

  test("a fresh lookup that finds a live copy skips the other known keys", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("live");
    const copy = (key: string) => ({
      messageId: key,
      payload: inboxPayload(object, { key, size: bytes.length }),
    });
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const refresh = () => graffiti.get(object.url, {}, { refresh: true });
    const live = await refresh();
    for (const key of ["other", "gone"]) {
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([copy(key)]));
      await refresh();
    }

    // We just read the live copy and got a 404 for "gone". The hint
    // doesn't need a third request to check "other".
    read.mockClear();
    read.mockImplementation(async (_, key) => {
      if (key === "gone") throw new GraffitiErrorNotFound();
      return bytes;
    });
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([message, copy("gone"), hint(message)]),
    );
    await expect(refresh()).resolves.toEqual(live);
    expect(has).not.toHaveBeenCalled();
    expect(read.mock.calls.some(([, key]) => key === "other")).toBe(false);
  });

  test("a fresh lookup forgets missing keys even when it finds a live copy", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("first");
    const second = {
      messageId: "second",
      payload: inboxPayload(object, { key: "second", size: bytes.length }),
    };
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const scan = await collectDiscovery(graffiti.discover([channel], {}));
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([second]));
    await graffiti.get(object.url, {}, { refresh: true });

    // The second key disappears. A refresh still finds the first.
    read.mockImplementation(async (_, key) => {
      if (key === "second") throw new GraffitiErrorNotFound();
      return bytes;
    });
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([second, message]));
    await graffiti.get(object.url, {}, { refresh: true });

    // Once the first key disappears we can report the deletion without
    // asking about the second key again.
    vi.mocked(graffiti.buckets.get).mockRejectedValueOnce(new GraffitiErrorNotFound());
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message]));
    const deleted = await collectDiscovery(graffiti.continueDiscover(scan.cursor));
    expect(deleted.entries).toEqual([{ object, tombstone: true }]);
    expect(has).not.toHaveBeenCalled();
  });

  test("a deletion hint needs a separate check only when the lookup used cached bytes", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("first");
    serveMessages(graffiti, [message, hint(message)]);
    const download = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);

    // A previously unknown key always gets a fresh read.
    await graffiti.get(object.url, {});
    expect(has).not.toHaveBeenCalled();

    // The next lookup can reuse those bytes even after the object is gone.
    has.mockResolvedValue(false);
    download.mockRejectedValue(new GraffitiErrorNotFound());
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(has).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "first");
  });

  test.each([false, true])(
    "a 404 on the older key triggers a check of the newer key (still present %s)",
    async (live) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("old");
      const replacement = {
        messageId: "new",
        payload: inboxPayload(object, { key: "new", size: bytes.length }),
      };
      serveMessages(graffiti, [message]);
      mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      const scan = await collectDiscovery(graffiti.discover([channel], {}));
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
      const next = await collectDiscovery(graffiti.continueDiscover(scan.cursor));

      // The only report is a 404 on the older of two previously verified keys.
      vi.mocked(graffiti.buckets.get).mockRejectedValueOnce(
        new GraffitiErrorNotFound(),
      );
      const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(live);
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([message]));
      const deleted = await collectDiscovery(graffiti.continueDiscover(next.cursor));
      expect(deleted.entries).toEqual(live ? [] : [{ object, tombstone: true }]);
      expect(has).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "new");
    },
  );
});
