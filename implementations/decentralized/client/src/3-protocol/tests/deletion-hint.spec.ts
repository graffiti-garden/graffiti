import { afterEach, describe, expect, test, vi } from "vitest";
import { GraffitiErrorCursorExpired, GraffitiErrorNotFound } from "@graffiti-garden/api";
import { inboxPayload, ValidationGraffiti, serveMessages, inboxPage, collectDiscovery, mockSession, actor, bucketEndpoint, inboxEndpoint, channel } from "./discovery-fixture.js";
import { channelTag } from "../src/inbox-tags.js";
import type { IndexedInboxMessage } from "../../1-services/src/inboxes/custom-cloudflare/tests/inbox-page.js";

function hint(message: IndexedInboxMessage): IndexedInboxMessage {
  return { messageId: "hint", body: { ...message.body, payload: inboxPayload(message.body.object, { d: true }), object: { ...message.body.object, value: { forged: true } } } };
}

describe("Verified deletion hints", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  test("deletes with a partial channel list and sends the hint for the known channel and URL", async () => {
    const graffiti = new ValidationGraffiti();
    const { message, bytes } = await graffiti.announcement("original", undefined, [channel, "undisclosed"]);
    const partial = { ...message.body.object, channels: [channel] };
    message.body.payload = inboxPayload(partial, { k: "original" });
    serveMessages(graffiti, [message]);
    mockSession(graffiti);
    vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(bytes);
    const remove = vi.spyOn(graffiti.services.buckets, "delete").mockResolvedValue();
    vi.spyOn(graffiti.inboxService, "unpin").mockResolvedValue();
    const send = vi.spyOn(graffiti.inboxService, "send").mockResolvedValue("hint");

    await expect(graffiti.delete(partial.url, { actor })).resolves.toEqual(partial);
    expect(remove).toHaveBeenCalledWith(bucketEndpoint, "original", "session-token");
    const { tags } = send.mock.calls[0][2];
    expect(tags).toHaveLength(2);
    expect(tags).toEqual(expect.arrayContaining([new TextEncoder().encode(partial.url), await channelTag(channel)]));
  });

  test.each([
    { field: "announcement locations", metadata: { n: [] } },
    { field: "deleted message ID", metadata: { t: "earlier-message" } },
  ])("rejects obsolete $field metadata", async ({ metadata }) => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    // The migration removed these fields. An old announcement must no longer
    // be accepted as either an ordinary object or a deletion hint.
    original.message.body.payload = inboxPayload(original.message.body.object, { k: "original", ...metadata });
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get");
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries)
      .toEqual([{ error: expect.objectContaining({ message: "Invalid inbox message metadata" }), origin: inboxEndpoint }]);
    expect(read).not.toHaveBeenCalled();
  });

  test("ignores hints for objects which were never verified", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [hint(original.message)]);
    const read = vi.spyOn(graffiti.services.buckets, "get");
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  test("does not let an unverified 404 delete a known storage key", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const forged = structuredClone(original.message);
    forged.messageId = "forged";
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([forged]));
    read.mockRejectedValueOnce(new GraffitiErrorNotFound("Not here"));
    expect((await collectDiscovery(graffiti.continueDiscover(first.cursor))).entries).toEqual([]);
    // The claimed URL/key is insufficient: the new announcement was never verified.
    expect((await graffiti.services.verification.read(original.message.body.object.url))
      .find(entry => entry.id === original.message.messageId)?.status).toBe("verified");
    expect(await graffiti.get(original.message.body.object.url, {})).toEqual(original.message.body.object);
  });

  test("a failed replacement read does not block a confirmed deletion and can recover later", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    const rotated = { ...original.message, messageId: "rotated", body: { ...original.message.body, payload: inboxPayload(original.message.body.object, { k: "rotated" }) } };
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([hint(original.message), rotated]));
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      throw new TypeError("Offline");
    });
    const failed = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    // The old key is gone. An unverified replacement cannot overrule that
    // observation; its ordinary read retry can deliver the object later.
    expect(failed.entries).toContainEqual({ tombstone: true, object: original.message.body.object });
    expect(failed.entries.some(entry => entry.error)).toBe(true);
    expect(JSON.parse(failed.cursor).hints).toEqual([]);
    clock.mockReturnValue(Date.now() + 1000);
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      return original.bytes;
    });
    expect((await collectDiscovery(graffiti.continueDiscover(failed.cursor))).entries)
      .toEqual([{ object: original.message.body.object }]);
  });

  test("a false hint cannot delete an existing verified object", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([hint(original.message)]));
    expect((await collectDiscovery(graffiti.continueDiscover(initial.cursor))).entries).toEqual([]);
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual([{ object: original.message.body.object }]);
  });

  test("an unrelated inbox failure does not block a confirmed deletion", async () => {
    const otherInbox = "https://example.test/other-inbox";
    const graffiti = new ValidationGraffiti([inboxEndpoint, otherInbox]);
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    vi.mocked(fetch).mockImplementation(async () => inboxPage([original.message]));
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    vi.mocked(fetch).mockImplementation(async url => {
      if (String(url) === `${otherInbox}/query`) throw new TypeError("Offline");
      return inboxPage([hint(original.message)]);
    });
    read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    const next = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    expect(next.entries).toContainEqual({ tombstone: true, object: original.message.body.object });
    expect(next.entries.some(entry => entry.error)).toBe(true);
    expect(JSON.parse(next.cursor).hints).toEqual([]);
  }, 10_000); // Includes the inbox history's existing five-second failure throttle.

  test("retries a failed deletion check and emits the verified original, not the hint payload", async () => {
    const graffiti = new ValidationGraffiti();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([hint(original.message)]));
    read.mockRejectedValueOnce(new TypeError("Offline"));
    const failed = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(failed.entries).toEqual([{ error: expect.any(Error), origin: inboxEndpoint }]);
    // Inbox progress is committed; only the failed URL check remains pending.
    expect(JSON.parse(failed.cursor).cursors).not.toEqual(JSON.parse(initial.cursor).cursors);
    expect(JSON.parse(failed.cursor).hints).toHaveLength(1);
    const attempts = read.mock.calls.length;
    await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(read).toHaveBeenCalledTimes(attempts);
    clock.mockReturnValue(Date.now() + 1000);

    read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
    const deleted = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(deleted.entries).toEqual([{ tombstone: true, object: original.message.body.object }]);
    // A raw cached page cannot resurrect the verified missing location.
    expect((await collectDiscovery(graffiti.discover([channel], {}, { refresh: false }))).entries)
      .toEqual([{ tombstone: true, object: original.message.body.object }]);
    // Losing evidence while a check is pending must expire the cursor,
    // not silently discard the deletion that this consumer still needs.
    vi.spyOn(graffiti.services.verification, "read").mockResolvedValue([]);
    await expect(collectDiscovery(graffiti.continueDiscover(failed.cursor)))
      .rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  });

  test("uses a matching original when an earlier verified copy omits channels", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    const maskedObject = { ...original.message.body.object, channels: [] };
    const masked = { ...original.message, messageId: "masked", body: {
      ...original.message.body, object: maskedObject, payload: inboxPayload(maskedObject, { k: "original" }),
    } };
    // Learn a masked copy first, as a shared inbox would provide.
    serveMessages(graffiti, [masked]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    await collectDiscovery(graffiti.discover([channel], {}));

    // A later query matches the full author copy, but not the masked copy.
    const schema = { properties: { channels: { contains: { const: channel } } } } as const;
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([original.message]));
    const first = await collectDiscovery(graffiti.discover([channel], schema));
    expect(first.entries).toEqual([{ object: original.message.body.object }]);

    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([hint(original.message)]));
    read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    const deleted = await collectDiscovery(graffiti.continueDiscover(first.cursor));
    // The earlier masked copy must not suppress this query's tombstone.
    expect(deleted.entries).toEqual([{ tombstone: true, object: original.message.body.object }]);
  });

  test("bounds deferred deletion checks without replaying healthy announcements", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const originals = await Promise.all(Array.from({ length: 34 }, (_, i) => graffiti.announcement(`object-${i}`)));
    serveMessages(graffiti, originals.map(original => original.message));
    const read = vi.spyOn(graffiti.services.buckets, "get").mockImplementation(async (_endpoint, key) =>
      originals.find(original => original.message.messageId === key)!.bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage(originals.map(({ message }) => ({ ...hint(message), messageId: `hint-${message.messageId}` }))));
    read.mockRejectedValue(new TypeError("Offline"));
    const failed = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(JSON.parse(failed.cursor).hints).toHaveLength(34);
    read.mockClear();
    clock.mockReturnValue(Date.now() + 1000);
    const retry = await collectDiscovery(graffiti.continueDiscover(failed.cursor));
    expect(read).toHaveBeenCalledTimes(32);
    expect(retry.entries.every(entry => entry.error)).toBe(true);
    // The two skipped checks are still due; repeated failures back off.
    read.mockClear();
    await collectDiscovery(graffiti.continueDiscover(retry.cursor));
    expect(read).toHaveBeenCalledTimes(2);
  });

  test("holds an early hint through validation and keeps a rotated storage key", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const rotated: IndexedInboxMessage = { ...original.message, messageId: "rotated", body: { ...original.message.body, payload: inboxPayload(original.message.body.object, { k: "rotated" }) } };
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([hint(original.message), rotated]));
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      return original.bytes;
    });
    const moved = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
    expect(moved.entries).toEqual([{ object: original.message.body.object }]);
    expect((await collectDiscovery(graffiti.discover([channel], {}, { refresh: false }))).entries)
      .toEqual([{ object: original.message.body.object }]);
  });

  test.each([false, true])("refresh keeps a live rotated key when the old key is gone (reverse order: %s)", async (reverse) => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    const rotated = { ...original.message, messageId: "rotated", body: { ...original.message.body, payload: inboxPayload(original.message.body.object, { k: "rotated" }) } };
    serveMessages(graffiti, reverse ? [rotated, original.message] : [original.message, rotated]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    await graffiti.get<{}>(original.message.body.object.url, {});

    // Both announcements were verified. Only the old key disappears, with
    // no deletion hint. Its 404 must not hide the still-available copy.
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      return original.bytes;
    });
    expect(await graffiti.get<{}>(original.message.body.object.url, {}, { refresh: true }))
      .toEqual(original.message.body.object);
    expect(await graffiti.get<{}>(original.message.body.object.url, {})).toEqual(original.message.body.object);
  });

  test("an unverified 404 is final without manufacturing a tombstone", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get")
      .mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    expect(first.entries).toEqual([]);
    expect(JSON.parse(JSON.parse(first.cursor).cursors[inboxEndpoint]).pending).toEqual([]);
    clock.mockReturnValue(Date.now() + 60 * 60 * 1000);
    expect((await collectDiscovery(graffiti.continueDiscover(first.cursor))).entries).toEqual([]);
    expect((await collectDiscovery(graffiti.discover([channel], {}))).entries).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("keeps a new key verified by another discovery while a deletion check waits", async () => {
    const graffiti = new ValidationGraffiti();
    const original = await graffiti.announcement("original");
    serveMessages(graffiti, [original.message]);
    const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
    const initial = await collectDiscovery(graffiti.discover([channel], {}));
    const rotated: IndexedInboxMessage = { ...original.message, messageId: "rotated", body: { ...original.message.body, payload: inboxPayload(original.message.body.object, { k: "rotated" }) } };

    // One discovery starts checking the old key. A different query learns
    // and verifies the replacement while that storage response is pending.
    let finishOldRead!: () => void;
    read.mockImplementation(async (_endpoint, key) => key === "rotated"
      ? original.bytes
      : new Promise<Uint8Array>((_resolve, reject) => {
          finishOldRead = () => reject(new GraffitiErrorNotFound("Old key gone"));
        }));
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([hint(original.message)]));
    const checking = collectDiscovery(graffiti.continueDiscover(initial.cursor));
    await vi.waitFor(() => expect(finishOldRead).toBeDefined());
    vi.mocked(fetch).mockResolvedValueOnce(inboxPage([rotated]));
    expect((await collectDiscovery(graffiti.discover<{}>([channel], { required: ["value"] }))).entries)
      .toEqual([{ object: original.message.body.object }]);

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
    const rotated: IndexedInboxMessage = { ...original.message, messageId: "rotated", body: { ...original.message.body, payload: inboxPayload(original.message.body.object, { k: "rotated" }) } };
    vi.mocked(fetch).mockImplementation(async (url) => inboxPage(String(url) === `${inboxEndpoint}/query`
      ? [rotating ? hint(original.message) : original.message] : rotating ? [rotated] : []));
    let release!: (bytes: Uint8Array) => void;
    vi.spyOn(graffiti.services.buckets, "get").mockImplementation(async (_endpoint, key) => {
      if (!rotating) return original.bytes;
      if (key === "original") throw new GraffitiErrorNotFound("Old key gone");
      // Only validation waits. The final liveness check reads it normally.
      if (!release) return new Promise<Uint8Array>((resolve) => { release = resolve; });
      return original.bytes;
    });
    const first = await collectDiscovery(graffiti.discover([channel], {}));
    rotating = true;
    const pending = collectDiscovery(graffiti.continueDiscover(first.cursor));
    await vi.waitFor(() => expect(release).toBeDefined());
    release(original.bytes);
    expect((await pending).entries).toEqual([{ object: original.message.body.object }]);
  });

});
