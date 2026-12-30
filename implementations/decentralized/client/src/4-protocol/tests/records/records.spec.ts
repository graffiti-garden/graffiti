import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { assert, expect, test } from "vitest";
import { Inboxes } from "../../../1-services/src/index.js";
import { InboxPayloadEncoder } from "../../../3-encodings/src/index.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";

const fixture = useProtocolTestEnvironment();

test("uses the full object URL for lookup and deletion", async () => {
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const object = await graffiti.post({ value: {}, channels: [session.actor] }, session);
  await expect(
    graffiti.get({ url: `${object.url}?other` }, {}, { session }),
  ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(graffiti.delete(`${object.url}#other`, session)).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(await graffiti.get(object.url, {}, { session })).toEqual(object);
  expect(await graffiti.delete(object.url, session)).toEqual(object);
});

test("publishes files as ordinary objects", async () => {
  const writer = createGraffiti();
  const session = fixture.sessions[0];
  const object = await writer.post(
    {
      value: { file: new Blob(["hello"]), type: "text/plain" },
      channels: [],
      allowed: [],
    },
    session,
  );
  const { personalInbox } = fixture.sessionMethods.resolveSession(session);
  const endpoint = personalInbox.serviceEndpoint;
  const messages = await Array.fromAsync(
    new Inboxes().query(
      endpoint,
      { url: object.url, schema: {} },
      { token: personalInbox.token },
    ),
  );
  expect(messages).toHaveLength(1);
  const inboxPayloads = new InboxPayloadEncoder();
  const payload = inboxPayloads.decode(messages[0].payload);
  expect(payload.objectUrl).toBe(object.url);
  assert(payload.storageReference);
  expect(payload.allowed).toEqual([]);
  expect(payload.storageReference.key).toBeTypeOf("string");
  expect(payload.storageReference.size).toBeGreaterThan(0);
  const read = createGraffiti().get(object.url, {}, { session });
  await expect(read).resolves.toEqual(object);
  await writer.delete(object.url, session);
});
