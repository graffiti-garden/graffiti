import { mockBucketDownloads } from "./bucket-fixture.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InboxPayloadEncoder } from "../../../3-encodings/src/index.js";
import { decode as dagCborDecode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { Inboxes } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import { Inboxes as InboxService } from "../../../1-services/src/index.js";
import { PinQueue } from "../../../1-services/src/inboxes/pins.js";
import {
  decentralizedSharedInbox,
  decentralizedTestUsers,
} from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";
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

describe("Deleted announcement cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("the author unpins all shared announcements for the URL regardless of storage key", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("post");
    const other = await graffiti.announcement("other");
    mockSession(graffiti);
    const session = { actor };
    const shared = "https://example.test/shared";
    const author = graffiti.sessions.resolveSession(session);
    author.sharedInboxes.push({
      ...author.personalInbox,
      serviceEndpoint: shared,
      token: "shared-token",
    });
    serveMessages(graffiti, []);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    const reference = { key: "post", size: bytes.length };
    graffiti.inboxes.query.mockImplementation((endpoint, query) => {
      if (!("url" in query)) {
        // Discovery can ignore the author's shared copy altogether.
        return inboxStream(endpoint === shared ? [message] : []);
      }
      if (endpoint !== shared) return inboxStream([message]);
      return inboxStream([
        { messageId: "invalid", payload: new Uint8Array() },
        { messageId: "different-url", payload: inboxPayload(other.object, reference) },
        { messageId: "hint", payload: inboxPayload(object) },
        {
          messageId: "older",
          payload: inboxPayload(object, { ...reference, key: "old" }),
        },
        // A pin may be pending or its status unknown.
        { ...message, messageId: "pending", pinnedByMe: false },
        { messageId: "unknown", payload: message.payload },
      ]);
    });

    const scan = await collectDiscovery(graffiti.discover([channel], {}, session));
    expect(scan.entries).toEqual([]);
    expect(read).not.toHaveBeenCalled();

    // A single failed release should not stop cleanup of the other messages.
    graffiti.inboxes.unpin.mockImplementation(InboxService.prototype.unpin);
    vi.spyOn(PinQueue.prototype, "request").mockImplementation(async (_, id) => {
      if (id === "pending") throw new Error("Unpin failed");
    });
    await graffiti.delete(object.url, session);
    expect(graffiti.inboxes.query).toHaveBeenCalledWith(
      shared,
      { url: object.url, schema: {} },
      { token: "shared-token", refresh: true },
    );
    await vi.waitFor(() => {
      const calls = graffiti.inboxes.unpin.mock.calls.filter(
        ([endpoint]) => endpoint === shared,
      );
      expect(calls).toHaveLength(3);
      expect(calls).toContainEqual([shared, "older", "shared-token"]);
      expect(calls).toContainEqual([shared, "pending", "shared-token"]);
      expect(calls).toContainEqual([shared, "unknown", "shared-token"]);
    });
    const keys = read.mock.calls.map(([, key]) => key);
    expect(new Set(keys)).toEqual(new Set(["post"]));
    expect(remove.mock.calls.map(([, key]) => key)).toEqual(["post"]);
  });

  test("the author still unpins personal and shared announcements when the last key is gone", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("post");
    mockSession(graffiti);
    const session = { actor };
    const author = graffiti.sessions.resolveSession(session);
    const shared = "https://example.test/shared";
    author.sharedInboxes.push({ ...author.personalInbox, serviceEndpoint: shared });
    serveMessages(graffiti, [message]);

    // The key disappears between reading the object and carrying out the deletion.
    vi.spyOn(graffiti.buckets, "get")
      .mockResolvedValueOnce(bytes)
      .mockRejectedValue(new GraffitiErrorNotFound());
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

    await graffiti.delete(object.url, session);
    expect(remove).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      for (const endpoint of [inboxEndpoint, shared])
        expect(graffiti.inboxes.unpin).toHaveBeenCalledWith(
          endpoint,
          message.messageId,
          "session-token",
        );
    });
  });

  test("the author reuses the personal inbox query to unpin all copies of the post", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    mockSession(graffiti);
    serveMessages(graffiti, [
      message,
      { messageId: "hint", payload: inboxPayload(object) },
      { ...message, messageId: "resend" },
    ]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");

    await graffiti.delete(object.url, { actor });

    expect(remove).toHaveBeenCalledOnce();
    const unpin = graffiti.inboxes.unpin;
    await vi.waitFor(() => expect(unpin).toHaveBeenCalledTimes(2));
    expect(graffiti.inboxes.query).toHaveBeenLastCalledWith(
      inboxEndpoint,
      { url: object.url, schema: {} },
      { token: "session-token", refresh: false },
    );
    for (const id of [message.messageId, "resend"])
      expect(unpin).toHaveBeenCalledWith(inboxEndpoint, id, "session-token");
  });

  test("a stalled shared lookup cannot delay deletion or prevent cleanup elsewhere", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("post");
    mockSession(graffiti);
    const owner = graffiti.sessions.resolveSession({ actor });
    const slow = "https://example.test/slow";
    const other = "https://example.test/other";
    for (const serviceEndpoint of [slow, other])
      owner.sharedInboxes.push({ ...owner.personalInbox, serviceEndpoint });
    serveMessages(graffiti, [message]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    const send = vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    const wait = Promise.withResolvers<void>();
    async function* stalled(): ReturnType<typeof inboxStream> {
      await wait.promise;
      throw new Error("Offline");
    }
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      endpoint === slow ? stalled() : inboxStream([message]),
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(graffiti.delete(object.url, { actor })).resolves.toEqual(object);
      expect(send.mock.calls.map(([endpoint]) => endpoint)).toContain(slow);
      await vi.waitFor(() =>
        expect(graffiti.inboxes.unpin).toHaveBeenCalledWith(
          other,
          message.messageId,
          "session-token",
        ),
      );
    } finally {
      wait.resolve();
    }
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });

  test("a 404 for an object we never verified leaves its pin alone", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("missing");
    original.message.pinnedByMe = true;
    serveMessages(graffiti, [original.message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.services.buckets).mockRejectedValue(
      new GraffitiErrorNotFound("Gone"),
    );
    const missing = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
    expect(missing.entries).toEqual([]);
    expect(JSON.parse(missing.cursor).pendingPostReads).toEqual({});

    // A missing key alone cannot establish deletion of the object.
    clock.mockReturnValue(Date.now() + 60_000);
    expect(
      (await collectDiscovery(graffiti.continueDiscover(missing.cursor, { actor })))
        .entries,
    ).toEqual([]);
    expect(read).toHaveBeenCalledOnce();
    expect(
      (
        await collectDiscovery(
          graffiti.discover([channel], {}, { session: { actor }, refresh: false }),
        )
      ).entries,
    ).toEqual([]);
    expect(graffiti.inboxes.unpin).not.toHaveBeenCalled();
  });

  test.each(["unpinned", "anonymous", "invalid"])(
    "does not unpin an %s announcement",
    async (mode) => {
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement(mode);
      original.message.pinnedByMe = mode !== "unpinned";
      if (mode === "invalid") original.bytes[original.bytes.length - 1] ^= 1;
      serveMessages(graffiti, [original.message]);
      if (mode !== "anonymous") mockSession(graffiti);
      const read = mockBucketDownloads(graffiti.services.buckets);
      if (mode === "invalid") read.mockResolvedValue(original.bytes);
      else read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      const unpin = vi.spyOn(graffiti.inboxService, "unpin").mockResolvedValue();
      const result = await collectDiscovery(
        graffiti.discover([channel], {}, mode === "anonymous" ? undefined : { actor }),
      );
      expect(result.entries).toEqual(
        mode === "invalid" ? [{ error: expect.any(Error), origin: inboxEndpoint }] : [],
      );
      expect(unpin).not.toHaveBeenCalled();
    },
  );

  test("delivers deletion despite a failed unpin without scheduling cleanup retries", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const unpin = graffiti.inboxes.unpin.mockImplementation(
      InboxService.prototype.unpin,
    );
    vi.spyOn(PinQueue.prototype, "request").mockRejectedValueOnce(
      new Error("Could not record cleanup"),
    );
    const first = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
    graffiti.inboxes.query.mockReturnValueOnce(
      inboxStream([
        {
          messageId: "hint",
          pinnedByMe: false,
          payload: inboxPayload(original.object),
        },
      ]),
    );
    read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
    const deleted = await collectDiscovery(
      graffiti.continueDiscover(first.cursor, { actor }),
    );
    expect(deleted.entries).toEqual([{ tombstone: true, object: original.object }]);
    expect(JSON.parse(deleted.cursor).deletionHints).toEqual([]);
    expect(unpin).toHaveBeenCalledWith(
      inboxEndpoint,
      original.message.messageId,
      "session-token",
    );
    clock.mockReturnValue(Date.now() + 1000);
    read.mockClear();
    unpin.mockClear().mockResolvedValue();
    const continued = await collectDiscovery(
      graffiti.continueDiscover(deleted.cursor, { actor }),
    );
    expect(continued.entries).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(unpin).not.toHaveBeenCalled();

    // Seeing the old announcement again may repeat the unpin.
    for (const refresh of [false, true]) {
      const replay = await collectDiscovery(
        graffiti.discover([channel], {}, { session: { actor }, refresh }),
      );
      expect(replay.entries).toEqual([]);
    }
    for (const args of unpin.mock.calls)
      expect(args).toEqual([
        inboxEndpoint,
        original.message.messageId,
        "session-token",
      ]);
  });

  test("get keeps the personal message pinned if the inbox refresh finds a replacement key", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("original");
    mockSession(graffiti);
    serveMessages(graffiti, [message]);
    mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const session = { actor };
    await graffiti.get(object.url, {}, session);

    // The old key is gone. Only the refreshed inbox has the new one.
    const hint = { messageId: "hint", payload: inboxPayload(object) };
    const replacement = {
      messageId: "replacement",
      payload: inboxPayload(object, { key: "new", size: bytes.length }),
    };
    vi.spyOn(graffiti.buckets, "has").mockImplementation(
      async (_, key) => key === "new",
    );
    graffiti.inboxes.query.mockImplementation((_, __, options) =>
      inboxStream(options?.refresh ? [hint, replacement] : [hint]),
    );

    await expect(graffiti.get(object.url, {}, session)).resolves.toEqual(object);
    expect(graffiti.inboxes.unpin).not.toHaveBeenCalled();
  });

  test.each(["originals", "hint only"])(
    "a refreshed get releases only the saved personal message after key rotation (%s)",
    async (mode) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      // The same object has copies under several keys.
      const copies = Array.from({ length: 12 }, (_, i) => ({
        ...message,
        messageId: String(i),
        payload: inboxPayload(object, {
          key: String(i % 3),
          size: bytes.length,
        }),
      }));
      serveMessages(graffiti, [message]);
      mockSession(graffiti);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
      await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      graffiti.inboxes.query.mockImplementation(() => inboxStream(copies));
      await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      if (mode === "hint only") {
        graffiti.inboxes.query.mockReturnValueOnce(
          inboxStream([
            { ...message, messageId: "hint", payload: inboxPayload(object) },
          ]),
        );
      }
      read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      const refresh = () =>
        graffiti.get(object.url, {}, { session: { actor }, refresh: true });
      await expect(refresh()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      const unpin = graffiti.inboxes.unpin;
      expect(unpin).toHaveBeenCalled();
      await expect(refresh()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      for (const args of unpin.mock.calls)
        expect(args).toEqual([inboxEndpoint, message.messageId, "session-token"]);
    },
  );

  test("cleans up when a refreshed get first observes a verified deletion", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const unpin = vi.spyOn(graffiti.inboxService, "unpin").mockResolvedValue();
    await collectDiscovery(graffiti.discover([channel], {}, { actor }));
    read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
    await expect(
      graffiti.get(original.object.url, {}, { session: { actor }, refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(unpin).toHaveBeenCalledWith(
      inboxEndpoint,
      original.message.messageId,
      "session-token",
    );
  });
});

describe("Deleted announcement cleanup with server", () => {
  const { sessions, environment } = useProtocolTestEnvironment();

  const inboxes = new Inboxes();
  const [owner, recipient] = decentralizedTestUsers;

  test("deleting immediately after publication releases both originals without discovery", async () => {
    const [session] = sessions;
    const writer = createGraffiti();
    const original = await writer.post(
      { value: {}, channels: [crypto.randomUUID()] },
      session,
    );
    const sponsored = async () =>
      (await environment.inboxMessagesFor(original.url)).filter(
        (row) => row.sponsor === owner.accountId,
      );
    await expect.poll(sponsored).toHaveLength(2);

    await writer.delete(original, session);
    await expect.poll(sponsored).toHaveLength(0);
  });

  test("omits old deletions when searching again", async () => {
    const [session] = sessions;
    const graffiti = createGraffiti();
    const object = await graffiti.post(
      { value: {}, channels: [crypto.randomUUID()] },
      session,
    );
    await collectDiscovery(graffiti.discover(object.channels, {}, { session }));
    await graffiti.delete(object, session);
    for (const refresh of [false, true]) {
      const replay = await collectDiscovery(
        graffiti.discover(object.channels, {}, { session, refresh }),
      );
      expect(replay.entries).toEqual([]);
    }
    // Replaying the deletion may repeat an unpin. The message stays unpinned.
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(object.url)).filter(
          (row) => row.sponsor === owner.accountId,
        ),
      )
      .toHaveLength(0);
  });

  test("a fresh reader ignores orphaned announcements after a failed unpin", async () => {
    const [session] = sessions;
    const writer = createGraffiti();
    const object = await writer.post(
      { value: {}, channels: [crypto.randomUUID()] },
      session,
    );
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(object.url)).filter(
          (row) => row.sponsor === owner.accountId,
        ),
      )
      .toHaveLength(2);
    const sharedId = (await environment.inboxMessagesFor(object.url)).find(
      (row) => row.inbox_id === "shared",
    )!.id;
    await inboxes.pin(decentralizedSharedInbox, sharedId, recipient.token);
    const unpin = vi
      .spyOn(PinQueue.prototype, "request")
      .mockRejectedValue(new TypeError("Could not record cleanup"));
    try {
      // The object is deleted and hints are sent, but both original pins remain.
      await writer.delete(object, session);
      await vi.waitFor(() => expect(unpin).toHaveBeenCalledTimes(2));
    } finally {
      unpin.mockRestore();
    }
    expect(
      (await environment.inboxMessagesFor(object.url)).filter(
        (row) => row.sponsor === owner.accountId,
      ),
    ).toHaveLength(2);

    // A fresh instance has no verification evidence from before the deletion.
    // The server still reports these originals as pinned by this account.
    const reader = createGraffiti();
    const scan = await collectDiscovery(
      reader.discover(object.channels, {}, { session }),
    );
    expect(scan.entries).toEqual([]);
    await collectDiscovery(reader.continueDiscover(scan.cursor, { session }));
    // Losing the local history can leave both announcements pinned. Neither
    // can bring back the deleted object or remove another account's pin.
    const after = await environment.inboxMessagesFor(object.url);
    expect(after.filter((row) => row.sponsor === owner.accountId)).toHaveLength(2);
    expect(
      after.filter((row) => row.sponsor === recipient.accountId).map((row) => row.id),
    ).toEqual([sharedId]);
  });

  test("deleting by URL on a new device releases only the author's pins for that post", async () => {
    const [session] = sessions;
    const writer = createGraffiti();
    const unrelated = await writer.post(
      { value: { keep: true }, channels: [crypto.randomUUID()] },
      session,
    );
    const original = await writer.post(
      { value: {}, channels: [crypto.randomUUID()] },
      session,
    );
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(original.url)).filter(
          (row) => row.sponsor === owner.accountId,
        ),
      )
      .toHaveLength(2);
    const originalRows = await environment.inboxMessagesFor(original.url);
    const authorSharedId = originalRows.find((row) => row.inbox_id === "shared")!.id;
    await inboxes.pin(decentralizedSharedInbox, authorSharedId, recipient.token);
    // This device has no publication history and has never read either inbox.
    await expect(createGraffiti().delete(original.url, session)).resolves.toEqual(
      original,
    );
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(original.url)).filter(
          (row) => row.sponsor === owner.accountId,
        ),
      )
      .toHaveLength(0);
    // Another account can keep its pin, but the post is gone from storage.
    await expect(createGraffiti().get(original.url, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    const after = await environment.inboxMessagesFor(original.url);
    expect(
      after.filter((row) => row.sponsor === recipient.accountId).map((row) => row.id),
    ).toEqual([authorSharedId]);
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(unrelated.url)).filter(
          (row) => row.sponsor === owner.accountId,
        ),
      )
      .toHaveLength(2);
    // Both new deletion hints remain unpinned; neither refers to an old entry ID.
    const inboxPayloads = new InboxPayloadEncoder();
    const hints = after.filter((row) => {
      const bytes = dagCborDecode<Uint8Array>(new Uint8Array(row.metadata));
      return inboxPayloads.decode(bytes).storageReference === undefined;
    });
    expect(hints).toHaveLength(2);
    expect(hints.every((row) => row.sponsor === null)).toBe(true);
    await writer.delete(unrelated, session);
  });

  test("a recipient unpins only its own verified personal original", async () => {
    const [authorSession, recipientSession] = sessions;
    const writer = createGraffiti();
    const reader = createGraffiti();
    const original = await writer.post(
      {
        value: {},
        channels: [crypto.randomUUID()],
        allowed: [recipientSession.actor],
      },
      authorSession,
    );
    const first = await collectDiscovery(
      reader.discover(original.channels, {}, { session: recipientSession }),
    );
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(original.url)).some(
          (row) => row.sponsor === recipient.accountId,
        ),
      )
      .toBe(true);
    // A private post's URL must never be sent to shared inboxes for cleanup.
    const query = vi.spyOn(InboxService.prototype, "query");
    try {
      await writer.delete(original, authorSession);
      const endpoints = query.mock.calls.map(([endpoint]) => endpoint);
      expect(new Set(endpoints)).toEqual(new Set([owner.inboxEndpoint]));
    } finally {
      query.mockRestore();
    }
    const deleted = await collectDiscovery(
      reader.continueDiscover(first.cursor, { session: recipientSession }),
    );
    expect(deleted.entries.some((item) => !item.error && item.tombstone)).toBe(true);
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(original.url)).every(
          (row) => row.sponsor === null,
        ),
      )
      .toBe(true);
  });
});
