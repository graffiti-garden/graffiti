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
        storageBucketKey: "later",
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

  test("a false hint cannot block deletion of a freshly verified copy", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [hint(message), message]);
    mockSession(graffiti);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const has = vi
      .spyOn(graffiti.buckets, "has")
      .mockRejectedValue(new Error("Offline"));
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

    await expect(graffiti.delete(object.url, { actor })).resolves.toEqual(object);
    expect(remove).toHaveBeenCalledWith(bucketEndpoint, "original", "session-token");
    expect(has).not.toHaveBeenCalled();
  });

  test("does not delete a key that has been reused for different bytes since it was cached", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    expect(await graffiti.get(object.url, {}, { actor })).toEqual(object);

    read.mockResolvedValue(new Uint8Array([42]));
    // No valid copy remains for this URL. The unrelated bytes must survive.
    await expect(graffiti.delete(object.url, { actor })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(remove).not.toHaveBeenCalled();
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
      const copy = (id: string, storageBucketKey: string, size = bytes.byteLength) => ({
        messageId: id,
        payload: inboxPayload(object, { storageBucketKey, size }),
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
              storageBucketKey: "live",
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
      expect(graffiti.inboxes.pin).toHaveBeenCalledExactlyOnceWith(
        inboxEndpoint,
        "live",
        "session-token",
      );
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
        storageBucketKey: "new",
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
    expect(read.mock.calls.filter(([, key]) => key === "old")).toHaveLength(1);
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

  test("expires a continuation when the reader marker survives a reload but its storage key is lost", async () => {
    const caches = mockCacheStorage();
    const first = new ValidationGraffiti();
    const { object, message, bytes } = await first.announcement("original");
    serveMessages(first, [message]);
    mockBucketDownloads(first.buckets).mockResolvedValue(bytes);
    const initial = await collectDiscovery(first.discover([channel], {}));
    expect(initial.entries).toEqual([{ object }]);

    caches("verification-state").entries.clear();
    const reloaded = new ValidationGraffiti();
    const deletion = hint(message);
    serveMessages(reloaded, [deletion]);
    reloaded.inboxes.query.mockReturnValueOnce(inboxStream([deletion]));
    const read = mockBucketDownloads(reloaded.buckets).mockRejectedValue(
      new GraffitiErrorNotFound("Gone"),
    );
    await expect(
      collectDiscovery(reloaded.continueDiscover(initial.cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    await expect(reloaded.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(read).not.toHaveBeenCalled();

    const rebuilt = await collectDiscovery(reloaded.discover([channel], {}));
    expect(rebuilt.entries).toEqual([]);
    expect(
      (await collectDiscovery(reloaded.continueDiscover(rebuilt.cursor))).entries,
    ).toEqual([]);
  });

  test.each([true, false])(
    "an author's deletion depends on keeping the complete receipt (evicted: %s)",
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
            storageBucketKey: "full",
            size: bytes.length,
          },
        ),
      };
      mockSession(graffiti);
      serveMessages(graffiti, [message, partial]);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      // An incomplete announcement can never supply the author's view.
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([partial]));
      await expect(graffiti.get(object.url, {}, { actor })).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      const initial = await collectDiscovery(
        graffiti.discover([channel], {}, { actor }),
      );
      expect(initial.entries).toEqual([{ object }]);

      // A false hint can still be dismissed by reading the live key.
      graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
      const live = await collectDiscovery(
        graffiti.continueDiscover(initial.cursor, { actor }),
      );
      expect(live.entries).toEqual([]);

      if (evicted) {
        const receipts = caches("verification-copies");
        expect(await receipts.values()).toMatchObject([{ id: message.messageId }]);
        receipts.entries.clear();
      }

      // The complete receipt can reproduce the author's result without asking
      // the inbox for its original message again.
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

  test("losing a page of receipts and the reader marker expires a deletion cursor", async () => {
    const stores = mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message, { ...message, messageId: "copy" }]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([{ object }]);

    stores("verification-pages").entries.clear();
    stores("verified-readers").entries.clear();
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    await expect(
      collectDiscovery(graffiti.continueDiscover(first.cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("a missing receipt does not lose the current key or a confirmed deletion", async () => {
    const stores = mockCacheStorage();
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("old");
    serveMessages(graffiti, [message]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const replacement = {
      ...message,
      messageId: "replacement",
      payload: inboxPayload(object, {
        storageBucketKey: "new",
        size: bytes.byteLength,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    const rotated = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    stores("verification-copies").entries.clear();

    // The current key is part of the URL index, even if this copy was evicted.
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const live = await collectDiscovery(graffiti.continueDiscover(rotated.cursor));
    expect(live.entries).toEqual([]);
    expect(has).toHaveBeenCalledExactlyOnceWith(bucketEndpoint, "new");

    // A continuation must still expire if a deletion needs the missing receipt.
    has.mockResolvedValue(false);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    await expect(
      collectDiscovery(graffiti.continueDiscover(live.cursor)),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    const reopened = new ValidationGraffiti();
    serveMessages(reopened, [message, replacement]);
    const reload = mockBucketDownloads(reopened.buckets).mockResolvedValue(bytes);
    // Losing a receipt does not make the cached bytes live again.
    await expect(reopened.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(reload).not.toHaveBeenCalled();

    // An explicit refresh can establish that the bytes are available again.
    await expect(reopened.get(object.url, {}, { refresh: true })).resolves.toEqual({
      ...object,
      channels: [],
    });
    expect(reload).toHaveBeenCalled();
  });

  test.each([true, false])(
    "a 404 expires a cursor that lost the reader's only receipt (reader marker retained: %s)",
    async (keepMarker) => {
      const stores = mockCacheStorage();
      const graffiti = new ValidationGraffiti();
      const { message, object, bytes } = await graffiti.announcement("original");
      serveMessages(graffiti, [message]);
      mockSession(graffiti);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);

      // Keep the guest's receipt and the shared key, but lose the author's copy.
      await graffiti.get(object.url, {});
      const first = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      expect(first.entries).toEqual([{ object }]);
      stores("verification-copies").entries.clear();
      if (!keepMarker) stores("verified-readers").entries.clear();

      read.mockRejectedValue(new GraffitiErrorNotFound());
      graffiti.inboxes.query.mockReturnValueOnce(
        inboxStream([{ ...message, messageId: "second" }, hint(message)]),
      );
      await expect(
        collectDiscovery(graffiti.continueDiscover(first.cursor, { actor })),
      ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);

      // The guest's cached result is still invalidated by the confirmed miss.
      read.mockClear();
      await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      expect(read).not.toHaveBeenCalled();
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
    expect(guest.entries).toEqual([]);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    read.mockClear();
    expect(
      (await collectDiscovery(graffiti.continueDiscover(guest.cursor))).entries,
    ).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  test.each(["available", "evicted"])(
    "each cursor handles the same missing key when the original bytes are %s",
    async (bytesState) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      serveMessages(graffiti, [message]);
      const read =
        bytesState === "available"
          ? mockBucketDownloads(graffiti.buckets)
          : vi.spyOn(graffiti.buckets, "get");
      read.mockResolvedValue(bytes);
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
        payload: inboxPayload(object, {
          storageBucketKey: "original",
          size: bytes.length,
          channels: ["forged"],
        }),
      };
      graffiti.inboxes.query.mockImplementation(() => inboxStream([copy]));
      read.mockRejectedValue(new GraffitiErrorNotFound());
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

  test("replaying an old miss cannot retire a newly verified key", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));

    // The replacement was announced before its bytes reached storage.
    const early = {
      messageId: "early",
      payload: inboxPayload(object, { storageBucketKey: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([early]));
    read.mockRejectedValueOnce(new GraffitiErrorNotFound());
    const missing = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(missing.entries).toEqual([]);

    const ready = { ...early, messageId: "ready" };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([ready]));
    const moved = await collectDiscovery(graffiti.continueDiscover(missing.cursor));
    expect(moved.entries).toEqual([{ object }]);

    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([early]));
    const replay = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(replay.entries.some((entry) => "tombstone" in entry)).toBe(false);
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
  });

  test("get uses the live copy when a retired key has been verified again", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const visible = await graffiti.get(object.url, {});
    read.mockRejectedValueOnce(new GraffitiErrorNotFound());
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);

    const fresh = { ...message, messageId: "fresh" };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([fresh]));
    const scan = await collectDiscovery(graffiti.discover([channel], {}));
    expect(scan.entries).toEqual([{ object }]);

    graffiti.inboxes.query.mockClear().mockImplementation(() => inboxStream([]));
    await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
    expect(graffiti.inboxes.query).not.toHaveBeenCalled();
  });

  test("a guest's 404 on a verified key invalidates the author's cached copy too", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await expect(graffiti.get(object.url, {}, { actor })).resolves.toEqual(object);
    read.mockRejectedValue(new GraffitiErrorNotFound());
    // A guest has no earlier result to retract.
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual(
      [],
    );
    read.mockClear().mockResolvedValue(bytes);
    await expect(graffiti.get(object.url, {}, { actor })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(read).not.toHaveBeenCalled();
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
        storageBucketKey: "unrelated",
        size: original.bytes.length,
      }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([forged]));
    read.mockRejectedValueOnce(new GraffitiErrorNotFound("Not here"));
    expect(
      (await collectDiscovery(graffiti.continueDiscover(first.cursor))).entries,
    ).toEqual([]);
    // The original verified copy is still available without another read.
    read.mockClear();
    graffiti.inboxes.query.mockClear();
    expect(await graffiti.get(original.object.url, {})).toEqual({
      ...original.object,
      channels: [],
    });
    expect(read).not.toHaveBeenCalled();
    expect(graffiti.inboxes.query).not.toHaveBeenCalled();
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
        storageBucketKey: "rotated",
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
    expect(JSON.parse(failed.cursor).hints).toEqual([]);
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
      payload: inboxPayload(object, { storageBucketKey: key, size: bytes.length }),
    });
    // A miss on an unrelated key must not produce a second tombstone.
    read.mockRejectedValueOnce(new GraffitiErrorNotFound());
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement("unrelated")]));
    const missing = await collectDiscovery(graffiti.continueDiscover(gone.cursor));
    expect(missing.entries).toEqual([]);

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
    expect(JSON.parse(waiting.cursor).hints).toMatchObject([{ url: first.object.url }]);
    expect(read).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(Date.now() + 1000);
    const recovered = await collectDiscovery(graffiti.continueDiscover(waiting.cursor));
    expect(recovered.entries).toEqual([]);
    expect(JSON.parse(recovered.cursor).hints).toEqual([]);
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
    expect(JSON.parse(failed.cursor).hints).toHaveLength(1);
    expect((await graffiti.get(object.url, {})).value).toEqual(object.value);
    expect(read).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(Date.now() + 1000);
    const recovered = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(recovered.entries).toEqual([]);
    expect(JSON.parse(recovered.cursor).hints).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("a smaller budget still distinguishes a large object from a deleted one", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, objectBytes } = await graffiti.prepareForStorage<{}>(
      { value: { text: "x".repeat(64 * 1024) }, channels: [channel] },
      actor,
    );
    const message = {
      messageId: "large",
      pinnedByMe: false,
      payload: inboxPayload(object, {
        storageBucketKey: "key",
        size: objectBytes.byteLength,
      }),
    };
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(objectBytes);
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
    expect(JSON.parse(next.cursor).hints).toEqual([]);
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
    expect(JSON.parse(failed.cursor).cursors).not.toEqual(
      JSON.parse(initial.cursor).cursors,
    );
    expect(JSON.parse(failed.cursor).hints).toHaveLength(1);
    // Neither an empty poll nor a repeated hint should recheck the cache
    // or report another error before the retry is due.
    const attempts = read.mock.calls.length;
    const lookup = vi.spyOn(graffiti.cache, "lookupUrl");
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
    // A fresh scan over the cached page need not reconstruct the deleted object.
    const load = vi.spyOn(graffiti, "verifyAnnouncement");
    load.mockClear();
    expect(
      (await collectDiscovery(graffiti.discover([channel], {}, { refresh: false })))
        .entries,
    ).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    // Losing evidence while a check is pending must expire the cursor,
    // not silently discard the deletion that this consumer still needs.
    caches("verification-state").entries.clear();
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
        storageBucketKey: "original",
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

  test("only a miss on the verified key can settle a deletion during backoff", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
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
      payload: inboxPayload(object, { storageBucketKey: "other", size: bytes.length }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([other]));
    const waiting = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(has).toHaveBeenCalledOnce();
    expect(waiting.entries).toEqual([]);
    expect(JSON.parse(waiting.cursor).hints).toEqual(JSON.parse(failed.cursor).hints);

    // A fresh miss on the verified key settles the same question immediately.
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([{ ...message, messageId: "another-copy" }]),
    );
    const deleted = await collectDiscovery(graffiti.continueDiscover(waiting.cursor));
    expect(deleted.entries).toEqual([{ object, tombstone: true }]);
    expect(has).toHaveBeenCalledOnce();
    expect(JSON.parse(deleted.cursor).hints).toEqual([]);
  });

  test("checks independent URLs concurrently and repeated hints only once", async () => {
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

  test("bounds deferred deletion checks without replaying healthy announcements", async () => {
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
    expect(JSON.parse(failed.cursor).hints).toHaveLength(34);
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
    "replaying an old key during rotation keeps the replacement current (%s)",
    async (operation) => {
      const graffiti = new ValidationGraffiti();
      const { message, object, bytes } = await graffiti.announcement("old");
      const replacement = {
        messageId: "new",
        payload: inboxPayload(object, { storageBucketKey: "new", size: bytes.length }),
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

  test("a reused old key cannot keep a deleted object alive", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("old");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const replacement = {
      messageId: "replacement",
      payload: inboxPayload(object, { storageBucketKey: "new", size: bytes.length }),
    };
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement]));
    const rotated = await collectDiscovery(graffiti.continueDiscover(first.cursor));

    // The bucket has reused the old key for a different object.
    const unrelated = await graffiti.announcement("unrelated");
    vi.spyOn(graffiti.buckets, "has").mockImplementation(
      async (_, key) => key === "old",
    );
    read.mockImplementation(async (_, key) => {
      if (key === "old") return unrelated.bytes;
      throw new GraffitiErrorNotFound();
    });
    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([hint(message)]));
    const deleted = await collectDiscovery(graffiti.continueDiscover(rotated.cursor));
    expect(deleted.entries).toEqual([{ object, tombstone: true }]);
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("a live key still counts when the query filters out the object", async () => {
    const graffiti = new ValidationGraffiti();
    const { message, object, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const { cursor } = await collectDiscovery(graffiti.discover([channel], {}));
    const replacement = {
      messageId: "new",
      payload: inboxPayload(object, { storageBucketKey: "new", size: bytes.length }),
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

    // A later lookup can still use the original without rediscovering it.
    graffiti.inboxes.query.mockImplementation(() => inboxStream([]));
    await expect(graffiti.get(object.url, {})).resolves.toEqual({
      ...object,
      channels: [],
    });
  });

  test("holds an early hint through validation and keeps a rotated storage key", async () => {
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
        storageBucketKey: "rotated",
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
    expect(moved.entries).toEqual([{ object: original.object }]);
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
          storageBucketKey: "rotated",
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
      const visible = { ...original.object, channels: [] };
      expect(
        await graffiti.get<{}>(original.object.url, {}, { refresh: true }),
      ).toEqual(visible);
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
        payload: inboxPayload(object, { storageBucketKey: "new", size: bytes.length }),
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
      // Subsequent lookups use the replacement directly.
      graffiti.inboxes.query.mockClear();
      await expect(graffiti.get(object.url, {})).resolves.toEqual(visible);
      expect(graffiti.inboxes.query).not.toHaveBeenCalled();
    },
  );

  test("a refresh can confirm deletion when only the hint remains in the inbox", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    serveMessages(graffiti, [message]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    await graffiti.get(object.url, {});

    graffiti.inboxes.query.mockImplementation(() => inboxStream([hint(message)]));
    vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
    await expect(
      graffiti.get(object.url, {}, { refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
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
      payload: inboxPayload(object, { storageBucketKey: "new", size: bytes.length }),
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
    expect(read).not.toHaveBeenCalled();
  });

  test("an unverified 404 needs neither a retry nor a tombstone", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(
      new GraffitiErrorNotFound("Deleted"),
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([]);
    expect(JSON.parse(first.cursor).pending).toEqual({});
    clock.mockReturnValue(Date.now() + 60 * 60 * 1000);
    expect(
      (await collectDiscovery(graffiti.continueDiscover(first.cursor))).entries,
    ).toEqual([]);
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual(
      [],
    );
    expect(read).toHaveBeenCalledTimes(1);
  });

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
        storageBucketKey: "rotated",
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

  test("waits for another inbox's new key before acting on a deletion hint", async () => {
    const otherInbox = "https://example.test/other-inbox";
    const graffiti = new ValidationGraffiti([inboxEndpoint, otherInbox]);
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    let rotating = false;
    const rotated: InboxMessage = {
      ...original.message,
      messageId: "rotated",
      payload: inboxPayload(original.object, {
        storageBucketKey: "rotated",
        size: original.bytes.byteLength,
      }),
    };
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream(
        endpoint === inboxEndpoint
          ? [rotating ? hint(original.message) : original.message]
          : rotating
            ? [rotated]
            : [],
      ),
    );
    let release!: (bytes: Uint8Array) => void;
    mockBucketDownloads(graffiti.services.buckets).mockImplementation(
      async (_endpoint, key) => {
        if (!rotating) return original.bytes;
        if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
        // Only validation waits. The final liveness check reads it normally.
        if (!release)
          return new Promise<Uint8Array>((resolve) => {
            release = resolve;
          });
        return original.bytes;
      },
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    rotating = true;
    const pending = collectDiscovery(graffiti.continueDiscover(first.cursor));
    await vi.waitFor(() => expect(release).toBeDefined());
    release(original.bytes);
    expect((await pending).entries).toEqual([{ object: original.object }]);
  });
});
