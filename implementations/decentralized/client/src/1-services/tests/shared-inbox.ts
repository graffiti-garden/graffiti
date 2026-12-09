import { expect } from "vitest";
import { PINNED_BY_ME_KEY, type Message, type SharedInbox } from "../index.js";

export async function expectSharedInboxPins(
  inbox: SharedInbox, endpoint: string, ownerToken: string, otherToken: string, message: Message<{}>,
) {
  const id = await inbox.send(endpoint, message);
  const reportedPins = async (token?: string) => {
    const page = await inbox.query(endpoint, { tags: message.t, schema: {} }, token);
    return page.results.map(message => ({ id: message.id, p: message[PINNED_BY_ME_KEY] }));
  };

  expect(await reportedPins(ownerToken)).toEqual([{ id, p: false }]);
  await inbox.pin(endpoint, [id], ownerToken);
  expect(await reportedPins(ownerToken)).toEqual([{ id, p: true }]);
  expect(await reportedPins(otherToken)).toEqual([{ id, p: false }]);
  expect(await reportedPins()).toEqual([{ id, p: false }]);

  for (const token of [ownerToken, otherToken]) {
    await inbox.pin(endpoint, [id, id], token);
  }
  expect(await reportedPins(otherToken)).toEqual([{ id, p: true }]);
  for (let i = 0; i < 2; i++) {
    await inbox.unpin(endpoint, [id, "missing"], ownerToken);
  }
  expect(await reportedPins(ownerToken)).toEqual([{ id, p: false }]);
  expect(await reportedPins(otherToken)).toEqual([{ id, p: true }]);
}
