import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { expect } from "vitest";
import type { PersonalInbox } from "../index.js";

export async function expectPersonalInboxPins(
  inbox: PersonalInbox, endpoint: string, token: string, { object, payload }: { object: GraffitiObjectBase; payload: Uint8Array },
) {
  const messageId = await inbox.send(endpoint, object, payload);
  const expectPin = async (pinnedByMe: boolean) => {
    const query = await inbox.query(endpoint, { url: object.url, schema: {} }, token);
    let exported = await inbox.export(endpoint, token);
    while (exported.hasMore && !exported.results.some(message => message.messageId === messageId)) {
      exported = await inbox.export(endpoint, token, exported.cursor);
    }
    for (const page of [query, exported]) {
      expect(page.results.find(message => message.messageId === messageId)).toEqual({ messageId, payload, pinnedByMe });
    }
  };

  await expectPin(false);
  await inbox.pin(endpoint, [messageId], token);
  await expectPin(true);
  await inbox.unpin(endpoint, [messageId], token);
  await expectPin(false);
}
