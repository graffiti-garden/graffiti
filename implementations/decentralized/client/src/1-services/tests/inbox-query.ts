import { expect } from "vitest";
import type { InboxQuery, PersonalInbox } from "../index.js";

export async function expectInboxQueries(inbox: Pick<PersonalInbox, "send" | "query">, endpoint: string, token: string) {
  const url = `graffiti:${crypto.randomUUID()}`;
  const channel = `channel:${crypto.randomUUID()}`;
  const object = { url, actor: "did:example:author", channels: [], value: { example: true } };
  const payload = Uint8Array.of(255, 0);
  const byUrl = await inbox.send(endpoint, { ...object, channels: [channel] }, payload);
  const byChannel = await inbox.send(endpoint, { ...object, url: `${url}-2`, channels: [url] }, payload);
  const ids = async (query: InboxQuery) => (await inbox.query(endpoint, query, token)).results.map(m => m.messageId);

  expect(await ids({ url, schema: {} })).toEqual([byUrl]);
  expect(await ids({ channels: [url], schema: {} })).toEqual([byChannel]);
  expect(await ids({ channels: [channel, "missing"], schema: {} })).toEqual([byUrl]);
  const nonmatching = { properties: { value: { required: ["missing"] } } } as const;
  expect(await ids({ url, schema: nonmatching })).toEqual([]);
  expect(await ids({ channels: [channel], schema: nonmatching })).toEqual([]);
}
