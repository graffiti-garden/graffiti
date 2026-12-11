import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { expect } from "vitest";
import type { SharedInbox } from "../index.js";

export async function expectSharedInboxPins(
  inbox: SharedInbox, endpoint: string, ownerToken: string, otherToken: string, { object, payload }: { object: GraffitiObjectBase; payload: Uint8Array },
) {
  const messageId = await inbox.send(endpoint, object, payload);
  const expectPin = async (pinnedByMe: boolean, token?: string) => {
    const page = await inbox.query(endpoint, { url: object.url, schema: {} }, token);
    expect(page.results).toEqual([{ messageId, payload, pinnedByMe }]);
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
