import { afterEach, describe, expect, test, vi } from "vitest";
import { decode as dagCborDecode, encode as dagCborEncode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound, type GraffitiSession } from "@graffiti-garden/api";
import type { GraffitiDecentralized } from "./5-graffiti";
import { Inboxes, PINNED_BY_ME_KEY } from "../1-services/4-inboxes";
import { DecentralizedTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "../../test/environment";
import { ValidationGraffiti, serveMessages, inboxPage, collectDiscovery, mockSession, inboxEndpoint, actor, channel } from "./5-discovery-errors-tests";

export function unpinCleanupTests() {
  describe("Deleted announcement cleanup", () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    test("does not retry cleanup after an unverified 404", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement("missing");
      original.message[PINNED_BY_ME_KEY] = true;
      serveMessages(graffiti, [original.message]);
      mockSession(graffiti);
      const read = vi.spyOn(graffiti.services.buckets, "get").mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      const failure = new TypeError("Offline");
      const unpin = vi.spyOn(graffiti.inboxService, "unpin").mockRejectedValue(failure);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const missing = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      expect(missing.entries).toEqual([]);
      expect(JSON.parse(JSON.parse(missing.cursor).cursors[inboxEndpoint]).pending).toEqual([]);
      expect(warn).toHaveBeenCalledWith("Could not unpin inbox announcements:", failure);

      // The leftover pin only retains an index entry. Do not retain cleanup
      // work, retry storage's authoritative 404, or manufacture a tombstone.
      clock.mockReturnValue(Date.now() + 60_000);
      expect((await collectDiscovery(graffiti.continueDiscover(missing.cursor, { actor }))).entries).toEqual([]);
      expect((await collectDiscovery(graffiti.discover([channel], {}, { session: { actor }, refresh: false }))).entries).toEqual([]);
      expect(unpin).toHaveBeenCalledExactlyOnceWith(inboxEndpoint, [original.message.id], "session-token");
      expect(read).toHaveBeenCalledTimes(1);
    });

    test.each(["unpinned", "anonymous", "invalid"])("does not unpin an %s announcement", async mode => {
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement(mode);
      original.message[PINNED_BY_ME_KEY] = mode !== "unpinned";
      if (mode === "invalid") original.message.m.o.value = { forged: true };
      serveMessages(graffiti, [original.message]);
      if (mode !== "anonymous") mockSession(graffiti);
      const read = vi.spyOn(graffiti.services.buckets, "get");
      if (mode === "invalid") read.mockResolvedValue(original.bytes);
      else read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      const unpin = vi.spyOn(graffiti.inboxService, "unpin").mockResolvedValue();
      const result = await collectDiscovery(graffiti.discover([channel], {}, mode === "anonymous" ? undefined : { actor }));
      expect(result.entries).toEqual(mode === "invalid" ? [{ error: expect.any(Error), origin: inboxEndpoint }] : []);
      expect(unpin).not.toHaveBeenCalled();
    });

    test("delivers deletion despite a failed unpin without scheduling cleanup retries", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement("original");
      // The inbox service handles HTTP batching for all the known originals.
      const originals = Array.from({ length: 101 }, (_, index) => ({ ...original.message, id: `original-${index}` }));
      serveMessages(graffiti, originals);
      mockSession(graffiti);
      const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
      const unpin = vi.spyOn(graffiti.inboxService, "unpin").mockRejectedValueOnce(new TypeError("Offline"));
      const first = await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      vi.mocked(fetch).mockResolvedValueOnce(inboxPage([
        { id: "hint", m: { ...original.message.m, m: dagCborEncode({ d: true }) } },
      ]));
      read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      const deleted = await collectDiscovery(graffiti.continueDiscover(first.cursor, { actor }));
      expect(deleted.entries).toEqual([{ tombstone: true, object: original.message.m.o }]);
      expect(JSON.parse(deleted.cursor).hints).toEqual([]);
      expect(unpin).toHaveBeenCalledExactlyOnceWith(inboxEndpoint, expect.any(Array), "session-token");
      expect(unpin.mock.calls[0][1].sort()).toEqual(originals.map(message => message.id).sort());
      clock.mockReturnValue(Date.now() + 1000);
      read.mockClear();
      unpin.mockResolvedValue();
      const continued = await collectDiscovery(graffiti.continueDiscover(deleted.cursor, { actor }));
      expect(continued.entries).toEqual([]);
      // Restarting discovery replays cached tombstones, not cleanup work.
      for (const refresh of [false, true]) {
        const replay = await collectDiscovery(graffiti.discover([channel], {}, { session: { actor }, refresh }));
        expect(replay.entries).toEqual([{ tombstone: true, object: original.message.m.o }]);
      }
      expect(unpin).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
    });

    test("cleans up when a refreshed get first observes a verified deletion", async () => {
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement("original");
      serveMessages(graffiti, [original.message]);
      mockSession(graffiti);
      const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(original.bytes);
      const unpin = vi.spyOn(graffiti.inboxService, "unpin").mockResolvedValue();
      await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      read.mockRejectedValue(new GraffitiErrorNotFound("Gone"));
      await expect(graffiti.get(original.message.m.o.url, {}, { session: { actor }, refresh: true }))
        .rejects.toBeInstanceOf(GraffitiErrorNotFound);
      await collectDiscovery(graffiti.discover([channel], {}, { actor }));
      expect(unpin).toHaveBeenCalledExactlyOnceWith(inboxEndpoint, [original.message.id], "session-token");
    });
  });
}

export function unpinCleanupIntegrationTests(environment: DecentralizedTestEnvironment,
  useGraffiti: () => GraffitiDecentralized, useSessions: () => GraffitiSession[]) {
  describe("Deleted announcement cleanup with server", () => {
    const inboxes = new Inboxes();
    const [owner, recipient] = decentralizedTestUsers;
    const rows = async (url: string) => (await environment.database()).prepare(`
      SELECT m.message_id AS id, m.metadata, i.inbox_id, p.account_id AS sponsor
      FROM inbox_messages m JOIN inboxes i ON i.inbox_seq = m.inbox_seq
      LEFT JOIN inbox_message_pins p ON p.message_seq = m.message_seq
      WHERE json_extract(m.object, '$.url') = ?
    `).bind(url).all<{ id: string; metadata: ArrayBuffer; inbox_id: string; sponsor: number | null }>();

    test("replays cached deletions without repeating unpin requests", async () => {
      const [session] = useSessions();
      const graffiti = useGraffiti();
      const object = await graffiti.post({ value: {}, channels: [crypto.randomUUID()] }, session);
      await collectDiscovery(graffiti.discover(object.channels, {}, { session }));
      await graffiti.delete(object, session);
      const unpin = vi.spyOn(Inboxes.prototype, "unpin");
      try {
        for (const refresh of [false, true]) {
          const replay = await collectDiscovery(graffiti.discover(object.channels, {}, { session, refresh }));
          expect(replay.entries).toContainEqual({ tombstone: true, object });
        }
        expect(unpin).not.toHaveBeenCalled();
      } finally { unpin.mockRestore(); }
    });

    test("recovers a failed delete unpin after losing the verification cache", async () => {
      const [session] = useSessions();
      const writer = useGraffiti();
      const object = await writer.post({ value: {}, channels: [crypto.randomUUID()] }, session);
      const sharedId = (await rows(object.url)).results.find(row => row.inbox_id === "shared")!.id;
      await inboxes.pin(decentralizedSharedInbox, [sharedId], recipient.token);
      const unpin = vi.spyOn(Inboxes.prototype, "unpin").mockRejectedValue(new TypeError("Offline during cleanup"));
      try {
        // The object is deleted and hints are sent, but both original pins remain.
        await writer.delete(object, session);
      } finally {
        unpin.mockRestore();
      }
      expect((await rows(object.url)).results.filter(row => row.sponsor === owner.accountId)).toHaveLength(2);

      // A fresh instance has no verification evidence from before the deletion.
      // The server still reports these originals as pinned by this account.
      const reader = useGraffiti();
      const scan = await collectDiscovery(reader.discover(object.channels, {}, { session }));
      expect(scan.entries).toEqual([]);
      await collectDiscovery(reader.continueDiscover(scan.cursor, { session }));
      const after = (await rows(object.url)).results;
      expect(after.filter(row => row.sponsor === owner.accountId)).toHaveLength(0);
      expect(after.filter(row => row.sponsor === recipient.accountId).map(row => row.id)).toEqual([sharedId]);
    });

    test("deletion on a new device cleans only known announcements without scanning other inboxes", async () => {
      const [session] = useSessions();
      const writer = useGraffiti();
      const unrelated = await writer.post({ value: { keep: true }, channels: [crypto.randomUUID()] }, session);
      const original = await writer.post({ value: {}, channels: [crypto.randomUUID()] }, session);
      const originalRows = (await rows(original.url)).results;
      const authorSharedId = originalRows.find(row => row.inbox_id === "shared")!.id;
      await inboxes.pin(decentralizedSharedInbox, [authorSharedId], recipient.token);
      // Deletion reads the personal original to find storage. Do not scan the
      // shared inbox just to find more pins; a separate audit can remove them.
      const query = vi.spyOn(Inboxes.prototype, "query");
      try {
        await useGraffiti().delete(original, session);
        expect(query.mock.calls.every(([endpoint]) => endpoint === owner.inboxEndpoint)).toBe(true);
      } finally { query.mockRestore(); }
      const after = (await rows(original.url)).results;
      expect(after.filter(row => row.sponsor === owner.accountId).map(row => row.id)).toEqual([authorSharedId]);
      expect(after.filter(row => row.sponsor === recipient.accountId).map(row => row.id)).toEqual([authorSharedId]);
      expect((await rows(unrelated.url)).results.filter(row => row.sponsor === owner.accountId)).toHaveLength(2);
      // Both new deletion hints remain unpinned; neither refers to an old entry ID.
      const hints = after.filter(row => {
        const bytes = dagCborDecode<Uint8Array>(new Uint8Array(row.metadata));
        return dagCborDecode<Record<string, unknown>>(bytes).d === true;
      });
      expect(hints).toHaveLength(2);
      expect(hints.every(row => row.sponsor === null)).toBe(true);
      await writer.delete(unrelated, session);
    });

    test("a recipient unpins only its own verified personal original", async () => {
      const [authorSession, recipientSession] = useSessions();
      const writer = useGraffiti();
      const reader = useGraffiti();
      const original = await writer.post({ value: {}, channels: [crypto.randomUUID()], allowed: [recipientSession.actor] }, authorSession);
      const first = await collectDiscovery(reader.discover(original.channels, {}, { session: recipientSession }));
      expect((await rows(original.url)).results.some(row => row.sponsor === recipient.accountId)).toBe(true);
      await writer.delete(original, authorSession);
      const deleted = await collectDiscovery(reader.continueDiscover(first.cursor, { session: recipientSession }));
      expect(deleted.entries.some(item => !item.error && item.tombstone)).toBe(true);
      expect((await rows(original.url)).results.every(row => row.sponsor === null)).toBe(true);
    });
  });
}
