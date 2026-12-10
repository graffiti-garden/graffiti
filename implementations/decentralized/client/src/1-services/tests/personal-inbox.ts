import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { expect } from "vitest";
import type { PersonalInbox } from "../index.js";

export async function expectPersonalInboxPins(
  inbox: PersonalInbox, endpoint: string, token: string, { object, ...body }: Parameters<PersonalInbox["send"]>[2] & { object: GraffitiObjectBase },
) {
  const messageId = await inbox.send(endpoint, object, body);
  const expectPin = async (pinnedByMe: boolean) => {
    const query = await inbox.query(endpoint, { tags: body.tags, schema: {} }, token);
    let exported = await inbox.export(endpoint, token);
    while (exported.hasMore && !exported.results.some(message => message.messageId === messageId)) {
      exported = await inbox.export(endpoint, token, exported.cursor);
    }
    for (const page of [query, exported]) {
      expect(page.results.find(message => message.messageId === messageId)).toEqual({ messageId, payload: body.payload, pinnedByMe });
    }
  };

  await expectPin(false);
  await inbox.pin(endpoint, [messageId], token);
  await expectPin(true);
  await inbox.unpin(endpoint, [messageId], token);
  await expectPin(false);
}
