import { expect } from "vitest";
import { PINNED_BY_ME_KEY, type Message, type PersonalInbox } from "../index.js";

export async function expectPersonalInboxPins(
  inbox: PersonalInbox, endpoint: string, token: string, message: Message<{}>,
) {
  const id = await inbox.send(endpoint, message);
  const reportedPins = async () => {
    const query = await inbox.query(endpoint, { tags: message.t, schema: {} }, token);
    let exported = await inbox.export(endpoint, token);
    while (exported.hasMore && !exported.results.some(message => message.id === id)) {
      exported = await inbox.export(endpoint, token, exported.cursor);
    }
    return [query, exported].map(page => page.results.find(message => message.id === id)?.[PINNED_BY_ME_KEY]);
  };

  expect(await reportedPins()).toEqual([false, false]);
  await inbox.pin(endpoint, [id], token);
  expect(await reportedPins()).toEqual([true, true]);
  await inbox.unpin(endpoint, [id], token);
  expect(await reportedPins()).toEqual([false, false]);
}
