import { describe, expect, test } from "vitest";
import { createInboxAdapters } from "../../../index.js";
import { expectPersonalInboxPins } from "../../../../tests/personal-inbox.js";
import { expectInboxQueries } from "../../../../tests/inbox-query.js";
import { decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";
import { usePinFixture } from "./pin-fixture.js";

describe("Personal inbox pins", () => {
  const [owner, other] = decentralizedTestUsers;
  const adapter = createInboxAdapters().personal(owner.inboxEndpoint);
  const { message, send, update, pins } = usePinFixture();

  test("queries by URL or channel and applies the schema", () =>
    expectInboxQueries(adapter, owner.inboxEndpoint, owner.token));

  test("send remains anonymous; only the owner can pin a personal inbox", async () => {
    await expectPersonalInboxPins(adapter, owner.inboxEndpoint, owner.token, message());
    const id = await send(owner.inboxEndpoint);
    // Delivery to another person's inbox requires neither read access nor a pin.
    expect((await pins(id)).results).toEqual([]);
    expect((await update(owner.inboxEndpoint, "pin", [id])).status).toBe(401);
    expect((await update(owner.inboxEndpoint, "pin", [id], other.token)).status).toBe(403);
    expect((await update(owner.inboxEndpoint, "pin", [id], owner.token)).status).toBe(204);
    expect((await pins(id)).results).toEqual([{ account_id: owner.accountId }]);
    await adapter.unpin(owner.inboxEndpoint, [id], owner.token);
  });
});
