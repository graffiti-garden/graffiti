import { describe, expect, test } from "vitest";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { Inboxes } from "../index.js";
import { Inboxes as InboxService } from "../../index.js";
import { sharedInboxTests } from "../../../../tests/index.js";
import { decentralizedSharedInbox, decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";
import { usePinFixture } from "./pin-fixture.js";

describe("Shared inbox pins", () => {
  const [owner, other] = decentralizedTestUsers;
  const { environment, message, send, update, pins } = usePinFixture();

  sharedInboxTests(
    () => new InboxService(new Inboxes()),
    decentralizedSharedInbox,
    owner.token,
    other.token,
  );

  test("fresh queries report each account's pins independently", async () => {
    const adapter = new Inboxes();
    const service = new InboxService(adapter);
    const { object, payload } = message();
    const endpoint = decentralizedSharedInbox;
    const id = await service.send(endpoint, object, payload);
    const pinnedBy = async (token: string) => {
      const query = { url: object.url, schema: {} };
      const entries = await Array.fromAsync(adapter.query(endpoint, query, { token }));
      return entries.find((entry) => entry.messageId === id)?.pinnedByMe;
    };

    await service.pin(endpoint, id, owner.token);
    await expect.poll(() => pinnedBy(owner.token)).toBe(true);
    expect(await pinnedBy(other.token)).toBe(false);
    await service.pin(endpoint, id, other.token);
    await expect.poll(() => pinnedBy(other.token)).toBe(true);
    await service.unpin(endpoint, id, owner.token);
    await expect.poll(() => pinnedBy(owner.token)).toBe(false);
    expect(await pinnedBy(other.token)).toBe(true);
    await service.unpin(endpoint, id, other.token);
    await expect.poll(() => pinnedBy(other.token)).toBe(false);
  });

  test("Cloudflare permits public reads of its shared inbox only", async () => {
    const inboxes = new Inboxes();
    const { object, payload } = message();
    const lookup = { url: object.url, schema: {} };
    const sharedId = await inboxes.send(decentralizedSharedInbox, object, payload);
    const personalId = await inboxes.send(owner.inboxEndpoint, object, payload);
    await inboxes.pin(decentralizedSharedInbox, sharedId, owner.token);
    const shared = await Array.fromAsync(inboxes.query(decentralizedSharedInbox, lookup));
    expect(shared).toEqual([{ messageId: sharedId, payload, pinnedByMe: false }]);
    await expect(inboxes.export(decentralizedSharedInbox, owner.token).next()).rejects.toThrow();
    await expect(inboxes.query(owner.inboxEndpoint, lookup).next()).rejects.toThrow();
    const personal = await Array.fromAsync(inboxes.query(owner.inboxEndpoint, lookup, { token: owner.token }));
    expect(personal).toMatchObject([{ messageId: personalId, payload }]);
  });

  test("pins are idempotent and accounts can only remove their own", async () => {
    const id = await send(decentralizedSharedInbox);
    const db = await environment.database();
    const createdAt = () => db.prepare(`
        SELECT p.created_at FROM inbox_message_pins p
        JOIN inbox_messages m ON m.message_seq = p.message_seq
        WHERE m.message_id = ? AND p.account_id = ?
      `).bind(id, owner.accountId).first<number>("created_at");
    const beforePin = Date.now();
    expect((await update(decentralizedSharedInbox, "pin", [id], owner.token)).status).toBe(204);
    const initialTimestamp = await createdAt();
    expect(initialTimestamp).toBeGreaterThanOrEqual(beforePin);
    expect(initialTimestamp).toBeLessThanOrEqual(Date.now());

    // Age this pin so timestamp preservation cannot pass accidentally when
    // two requests happen during the same millisecond.
    await db.prepare(`UPDATE inbox_message_pins SET created_at = 0
        WHERE account_id = ? AND message_seq IN (
          SELECT message_seq FROM inbox_messages WHERE message_id = ?
        )`).bind(owner.accountId, id).run();
    for (const token of [owner.token, other.token]) {
      expect((await update(decentralizedSharedInbox, "pin", [id, id], token)).status).toBe(204);
    }
    expect((await pins(id)).results).toEqual([{ account_id: owner.accountId }, { account_id: other.accountId }]);
    expect(await createdAt()).toBe(0);
    for (let i = 0; i < 2; i++) {
      expect((await update(decentralizedSharedInbox, "unpin", [id, "missing"], owner.token)).status).toBe(204);
    }
    // Removing one sponsor cannot remove another sponsor's pin or the message.
    expect((await pins(id)).results).toEqual([{ account_id: other.accountId }]);

    // Repinning starts a new sponsorship with a fresh creation time.
    const beforeRepin = Date.now();
    expect((await update(decentralizedSharedInbox, "pin", [id], owner.token)).status).toBe(204);
    const repinnedTimestamp = await createdAt();
    expect(repinnedTimestamp).toBeGreaterThanOrEqual(beforeRepin);
    expect(repinnedTimestamp).toBeLessThanOrEqual(Date.now());
  });

  test("isolates missing and foreign IDs when the worker rejects a mixed batch", async () => {
    const id = await send(decentralizedSharedInbox);
    const foreign = await send(owner.inboxEndpoint);
    const response = await update(
      decentralizedSharedInbox, "pin", [id, "missing", foreign, "missing"], owner.token,
    );
    expect(response.status).toBe(404);
    expect((await pins(id)).results).toEqual([]);

    const inboxes = new Inboxes();
    const pin = (target: string) => inboxes.pin(decentralizedSharedInbox, target, owner.token);
    await Promise.all([
      pin(id),
      expect(pin("missing")).rejects.toThrow(GraffitiErrorNotFound),
      expect(pin(foreign)).rejects.toThrow(GraffitiErrorNotFound),
    ]);
    expect((await pins(id)).results).toEqual([{ account_id: owner.accountId }]);
    expect((await pins(foreign)).results).toEqual([]);
  });

  test("bounds batches and accepts the full batch without exceeding SQL parameter limits", async () => {
    const ids = await Promise.all(Array.from({ length: 100 }, () => send(decentralizedSharedInbox)));
    expect((await update(decentralizedSharedInbox, "pin", [], owner.token)).status).toBe(400);
    expect((await update(decentralizedSharedInbox, "pin", [...ids, "extra"], owner.token)).status).toBe(400);
    expect((await update(decentralizedSharedInbox, "pin", ids, owner.token)).status).toBe(204);
    for (const id of ids) expect((await pins(id)).results).toEqual([{ account_id: owner.accountId }]);
  });
});
