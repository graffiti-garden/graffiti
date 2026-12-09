import { expect } from "vitest";
import type { InboxMessageBody, SharedInbox } from "../index.js";

export async function expectSharedInboxPins(
  inbox: SharedInbox, endpoint: string, ownerToken: string, otherToken: string, body: InboxMessageBody,
) {
  const messageId = await inbox.send(endpoint, body);
  const expectPin = async (pinnedByMe: boolean, token?: string) => {
    const page = await inbox.query(endpoint, { tags: body.tags, schema: {} }, token);
    expect(page.results).toMatchObject([{ messageId, body, pinnedByMe }]);
  };

  await expectPin(false, ownerToken);
  await inbox.pin(endpoint, [messageId], ownerToken);
  await expectPin(true, ownerToken);
  await expectPin(false, otherToken);
  await expectPin(false);

  for (const token of [ownerToken, otherToken]) {
    await inbox.pin(endpoint, [messageId, messageId], token);
  }
  await expectPin(true, otherToken);
  for (let i = 0; i < 2; i++) {
    await inbox.unpin(endpoint, [messageId, "missing"], ownerToken);
  }
  await expectPin(false, ownerToken);
  await expectPin(true, otherToken);
}
