import { mockBucketDownloads } from "./bucket-fixture.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InboxPayloadEncoder } from "../../../3-encodings/src/index.js";
import { decode as dagCborDecode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { Inboxes } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import { Inboxes as InboxService } from "../../../1-services/src/index.js";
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

  test("remembering the author's shared pin requires no bucket check", async () => {
    const graffiti = new ValidationGraffiti();
    const { object, message, bytes } = await graffiti.announcement("post");
    mockSession(graffiti);
    const session = { actor };
    const shared = "https://example.test/shared";
    const author = graffiti.sessions.resolveSession(session);
    author.sharedInboxes.push({ ...author.personalInbox, serviceEndpoint: shared });
    serveMessages(graffiti, []);
    let personal = false;
    graffiti.inboxes.query.mockImplementation((endpoint) =>
      inboxStream(
        endpoint === shared
          ? [{ ...message, messageId: "sponsored", pinnedByMe: true }]
          : personal
            ? [message]
            : [],
      ),
    );
    const has = vi.spyOn(graffiti.buckets, "has").mockResolvedValue(true);
    const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}, session));
    expect(first.entries).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(has).not.toHaveBeenCalled();

    personal = true;
    const second = await collectDiscovery(graffiti.discover([channel], {}, session));
    expect(second.entries).toEqual([{ object }]);
    expect(has).not.toHaveBeenCalled();
    vi.spyOn(graffiti.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxes, "send").mockResolvedValue("hint");
    await graffiti.delete(object.url, session);
    expect(graffiti.inboxes.unpin).toHaveBeenCalledWith(
      shared,
      "sponsored",
      "session-token",
    );
  });

  test("an unverified 404 leaves an orphaned pin alone", async () => {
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
    expect(JSON.parse(missing.cursor).pending).toEqual({});

    // A missing key alone cannot establish deletion of the object.
    clock.mockReturnValue(Date.now() + 60_000);
    expect(
      (await collectDiscovery(graffiti.continueDiscover(missing.cursor, { actor })))
        .entries,
    ).toEqual([]);
    expect(
      (
        await collectDiscovery(
          graffiti.discover([channel], {}, { session: { actor }, refresh: false }),
        )
      ).entries,
    ).toEqual([]);
    expect(graffiti.inboxes.unpin).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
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
    // The inbox service handles HTTP batching for all the known originals.
    const originals = Array.from({ length: 101 }, (_, index) => ({
      ...original.message,
      messageId: `original-${index}`,
    }));
    serveMessages(graffiti, originals);
    mockSession(graffiti);
    const read = mockBucketDownloads(graffiti.services.buckets).mockResolvedValue(
      original.bytes,
    );
    const unpin = vi
      .spyOn(graffiti.inboxService, "unpin")
      .mockRejectedValueOnce(new TypeError("Offline"));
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
    expect(JSON.parse(deleted.cursor).hints).toEqual([]);
    expect(unpin.mock.calls).toHaveLength(originals.length);
    expect(unpin.mock.calls).toEqual(
      expect.arrayContaining(
        originals.map(({ messageId }) => [inboxEndpoint, messageId, "session-token"]),
      ),
    );
    clock.mockReturnValue(Date.now() + 1000);
    read.mockClear();
    unpin.mockResolvedValue();
    const continued = await collectDiscovery(
      graffiti.continueDiscover(deleted.cursor, { actor }),
    );
    expect(continued.entries).toEqual([]);
    // A new discovery skips old deletions and leaves their pins alone.
    for (const refresh of [false, true]) {
      const replay = await collectDiscovery(
        graffiti.discover([channel], {}, { session: { actor }, refresh }),
      );
      expect(replay.entries).toEqual([]);
    }
    expect(unpin).toHaveBeenCalledTimes(originals.length);
    expect(read).not.toHaveBeenCalled();
  });

  test.each(["originals", "hint only"])(
    "a refreshed get releases each deleted copy once (%s)",
    async (mode) => {
      const graffiti = new ValidationGraffiti();
      const { object, message, bytes } = await graffiti.announcement("original");
      // The same object has copies under several keys.
      const copies = Array.from({ length: 12 }, (_, i) => ({
        ...message,
        messageId: String(i),
        payload: inboxPayload(object, {
          storageBucketKey: String(i % 3),
          size: bytes.length,
        }),
      }));
      serveMessages(graffiti, copies);
      mockSession(graffiti);
      const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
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
      expect(unpin).toHaveBeenCalledTimes(copies.length);
      for (const { messageId } of copies)
        expect(unpin).toHaveBeenCalledWith(inboxEndpoint, messageId, "session-token");
      await expect(refresh()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      expect(unpin).toHaveBeenCalledTimes(copies.length);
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
    await collectDiscovery(graffiti.discover([channel], {}, { actor }));
    expect(unpin).toHaveBeenCalledExactlyOnceWith(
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

    const query = vi.spyOn(Inboxes.prototype, "query");
    try {
      await writer.delete(original, session);
      await expect.poll(sponsored).toHaveLength(0);
      expect(
        query.mock.calls.every(([endpoint]) => endpoint === owner.inboxEndpoint),
      ).toBe(true);
    } finally {
      query.mockRestore();
    }
  });

  test("omits old deletions without repeating unpin requests", async () => {
    const [session] = sessions;
    const graffiti = createGraffiti();
    const object = await graffiti.post(
      { value: {}, channels: [crypto.randomUUID()] },
      session,
    );
    await collectDiscovery(graffiti.discover(object.channels, {}, { session }));
    await graffiti.delete(object, session);
    const unpin = vi.spyOn(InboxService.prototype, "unpin");
    try {
      for (const refresh of [false, true]) {
        const replay = await collectDiscovery(
          graffiti.discover(object.channels, {}, { session, refresh }),
        );
        expect(replay.entries).toEqual([]);
      }
      expect(unpin).not.toHaveBeenCalled();
    } finally {
      unpin.mockRestore();
    }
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
      .spyOn(InboxService.prototype, "unpin")
      .mockRejectedValue(new TypeError("Could not record cleanup"));
    try {
      // The object is deleted and hints are sent, but both original pins remain.
      await writer.delete(object, session);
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

  test("deletion on a new device cleans only known announcements without scanning other inboxes", async () => {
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
    // Deletion reads the personal original to find storage. Do not scan the
    // shared inbox just to find more pins; a separate audit can remove them.
    const query = vi.spyOn(Inboxes.prototype, "query");
    try {
      await createGraffiti().delete(original, session);
      expect(
        query.mock.calls.every(([endpoint]) => endpoint === owner.inboxEndpoint),
      ).toBe(true);
    } finally {
      query.mockRestore();
    }
    await expect
      .poll(async () =>
        (await environment.inboxMessagesFor(original.url)).filter(
          (row) => row.sponsor === owner.accountId,
        ),
      )
      .toHaveLength(1);
    const after = await environment.inboxMessagesFor(original.url);
    expect(
      after.filter((row) => row.sponsor === owner.accountId).map((row) => row.id),
    ).toEqual([authorSharedId]);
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
      return inboxPayloads.decode(bytes).record === undefined;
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
    await writer.delete(original, authorSession);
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
