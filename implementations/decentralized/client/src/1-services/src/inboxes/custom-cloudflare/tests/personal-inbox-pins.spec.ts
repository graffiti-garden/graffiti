import { describe, expect, test } from "vitest";
import { Inboxes } from "../index.js";
import { Inboxes as InboxService } from "../../index.js";
import { personalInboxTests } from "../../../../tests/index.js";
import { decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";
import { usePinFixture } from "./pin-fixture.js";

describe("Personal inbox pins", () => {
  const [owner, other] = decentralizedTestUsers;
  const adapter = new Inboxes();
  const { message, send, update, pins } = usePinFixture();

  personalInboxTests(() => new InboxService(new Inboxes()), owner.inboxEndpoint, owner.token);

  test("export reflects repeated pin and unpin requests", async () => {
    const service = new InboxService(adapter);
    const endpoint = owner.inboxEndpoint;
    const id = await send(endpoint);
    const pinned = async () => {
      const messages = await Array.fromAsync(service.export(endpoint, owner.token));
      return messages.find((entry) => entry.messageId === id)?.pinnedByMe;
    };

    expect(await pinned()).toBe(false);
    await service.pin(endpoint, id, owner.token);
    await service.pin(endpoint, id, owner.token);
    await expect.poll(pinned).toBe(true);
    await service.unpin(endpoint, id, owner.token);
    await service.unpin(endpoint, id, owner.token);
    await expect.poll(pinned).toBe(false);
  });

  test("export preserves channel lookup across serialization and a fresh adapter", async () => {
    const channel = crypto.randomUUID();
    const { object, payload } = message();
    const id = await adapter.send(owner.inboxEndpoint, { ...object, channels: [channel] }, payload);
    await adapter.pin(owner.inboxEndpoint, id, owner.token);
    const entries = await Array.fromAsync(adapter.export(owner.inboxEndpoint, owner.token));
    const entry = entries.find((item) => item.messageId === id);
    if (!entry) throw new Error("Export did not include the message");
    expect(entry).toEqual({ messageId: id, channels: [channel], payload, pinnedByMe: true });
    const restored = structuredClone(entry);
    const destination = new Inboxes();
    const copy = await destination.send(
      other.inboxEndpoint, { ...object, channels: restored.channels }, restored.payload,
    );
    const matches = await Array.fromAsync(
      destination.query(other.inboxEndpoint, { channels: [channel], schema: {} }, { token: other.token }),
    );
    expect(matches).toEqual([{ messageId: copy, payload, pinnedByMe: false }]);
    await expect(adapter.export(owner.inboxEndpoint, other.token).next()).rejects.toThrow();
  });

  test("send remains anonymous; only the owner can pin a personal inbox", async () => {
    const id = await send(owner.inboxEndpoint);
    // Delivery to another person's inbox requires neither read access nor a pin.
    expect((await pins(id)).results).toEqual([]);
    expect((await update(owner.inboxEndpoint, "pin", [id])).status).toBe(401);
    expect((await update(owner.inboxEndpoint, "pin", [id], other.token)).status).toBe(403);
    expect((await update(owner.inboxEndpoint, "pin", [id], owner.token)).status).toBe(204);
    expect((await pins(id)).results).toEqual([{ account_id: owner.accountId }]);
    await adapter.unpin(owner.inboxEndpoint, id, owner.token);
  });
});
