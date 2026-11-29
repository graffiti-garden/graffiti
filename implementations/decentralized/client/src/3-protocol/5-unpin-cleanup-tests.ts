import { afterEach, describe, expect, test, vi } from "vitest";
import { decode as dagCborDecode, encode as dagCborEncode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound, type GraffitiSession } from "@graffiti-garden/api";
import type { GraffitiDecentralized } from "./5-graffiti";
import { Inboxes } from "../1-services/4-inboxes";
import { DecentralizedTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "../../test/environment";
import { ValidationGraffiti, serveMessages, inboxPage, collectDiscovery, mockSession, inboxEndpoint, actor, channel } from "./5-discovery-errors-tests";

export function unpinCleanupTests() {
  describe("Deleted announcement cleanup", () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    test("delivers deletion before a failed unpin and retries cleanup on a later poll", async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const graffiti = new ValidationGraffiti();
      const original = await graffiti.announcement("original");
      // More originals than one HTTP pin/unpin request allows.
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
      expect(deleted.entries).toEqual([
        { tombstone: true, object: original.message.m.o },
        { error: expect.any(Error), origin: inboxEndpoint },
      ]);
      expect(unpin).toHaveBeenCalledTimes(1);
      expect(unpin.mock.calls[0][1]).toHaveLength(100);
      clock.mockReturnValue(Date.now() + 1000);
      read.mockClear();
      unpin.mockResolvedValue();
      const retried = await collectDiscovery(graffiti.continueDiscover(deleted.cursor, { actor }));
      expect(retried.entries.every(item => !item.error && item.tombstone)).toBe(true);
      expect(JSON.parse(retried.cursor).hints).toEqual([]);
      const batches = unpin.mock.calls.slice(1);
      expect(batches.map(([, ids]) => ids.length)).toEqual([100, 1]);
      expect(batches.flatMap(([, ids]) => ids).sort()).toEqual(originals.map(m => m.id).sort());
      expect(batches.every(([endpoint, , token]) => endpoint === inboxEndpoint && token === "session-token")).toBe(true);
      expect(read).not.toHaveBeenCalled();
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

    test("deletion on a new device releases its original pins without trusting legacy IDs", async () => {
      const [session] = useSessions();
      const writer = useGraffiti();
      const unrelated = await writer.post({ value: { keep: true }, channels: [crypto.randomUUID()] }, session);
      const original = await writer.post({ value: {}, channels: [crypto.randomUUID()] }, session);
      const originalRows = (await rows(original.url)).results;
      const unrelatedId = (await rows(unrelated.url)).results.find(row => row.inbox_id === "shared")!.id;
      const authorSharedId = originalRows.find(row => row.inbox_id === "shared")!.id;
      await inboxes.pin(decentralizedSharedInbox, [authorSharedId], recipient.token);
      const page = await inboxes.query(owner.inboxEndpoint, { tags: [new TextEncoder().encode(original.url)], schema: {} }, owner.token);
      const self = page.results[0].m;
      const metadata = dagCborDecode<Record<string, unknown>>(self.m);
      // This is valid object data with forged bookkeeping. The sender must not
      // be able to make an author's deletion unpin some other object.
      await inboxes.send(owner.inboxEndpoint, { ...self, m: dagCborEncode({ ...metadata,
        n: [{ e: decentralizedSharedInbox, id: unrelatedId }],
      }) });
      await useGraffiti().delete(original, session);
      const after = (await rows(original.url)).results;
      expect(after.filter(row => row.sponsor === owner.accountId)).toEqual([]);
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
