import { GraffitiErrorNotFound } from "@graffiti-garden/api";

import { assert, expect, test, vi } from "vitest";
import { decentralizedSharedInbox } from "../../../1-services/src/common/custom/tests/environment.js";
import { Inboxes } from "../../../1-services/src/index.js";
import { Protocol as GraffitiDecentralized } from "../../index.js";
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

test("preserves MIME parameters while matching exact types and wildcards", async () => {
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const original = new Blob(["image"], {
    type: 'image/png; label="a,b;c"; custom=abcdef',
  });
  const url = await graffiti.postMedia({ data: original }, session);
  for (const type of ["image/png", "image/*", "*/*"]) {
    const { data } = await graffiti.getMedia(
      url,
      { types: [type], maxBytes: 5 },
      { session },
    );
    expect(data.type).toBe(original.type);
    expect(await data.text()).toBe("image");
  }
  await graffiti.deleteMedia(url, session);
});

test("publishes files as ordinary objects without a record kind", async () => {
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
  expect(payload.kind).toBeUndefined();
  expect(payload.allowed).toEqual([]);
  expect(payload.storageReference.key).toBeTypeOf("string");
  expect(payload.storageReference.size).toBeGreaterThan(0);
  const read = createGraffiti().get(object.url, {}, { session });
  await expect(read).resolves.toEqual(object);
  await writer.delete(object.url, session);
});

test("keeps new media records separate from ordinary objects", async () => {
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const url = await graffiti.postMedia({ data: new Blob(["image"]) }, session);
  await expect(graffiti.get(url, {}, { session })).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  await expect(graffiti.delete(url, session)).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe(
    "image",
  );
  await graffiti.deleteMedia(url, session);
});

test("accepts legacy records but cannot turn a new post into an alias of old media", async () => {
  // Omit the record kind from both the stored record and its announcement.
  const legacy = new GraffitiDecentralized({
    defaultInboxEndpoints: [decentralizedSharedInbox],
  });
  const { storageRecordEncoder, inboxPayloadEncoder } = legacy;
  const encodeRecord = storageRecordEncoder.encode.bind(storageRecordEncoder);
  vi.spyOn(storageRecordEncoder, "encode").mockImplementation((method, record) =>
    encodeRecord(method, { ...record, kind: undefined }),
  );
  const encodePayload = inboxPayloadEncoder.encode.bind(inboxPayloadEncoder);
  vi.spyOn(inboxPayloadEncoder, "encode").mockImplementation((method, payload) =>
    encodePayload(
      method,
      payload.storageReference ? { ...payload, kind: undefined } : payload,
    ),
  );
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const object = await legacy.post(
    { value: { text: "old note" }, channels: [] },
    session,
  );
  const url = await legacy.postMedia(
    { data: new Blob(["old image"]), allowed: [] },
    session,
  );
  expect(await graffiti.get(object.url, {}, { session })).toEqual(object);
  expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe(
    "old image",
  );

  // Legacy backing objects remain accessible. Copying their storage key into
  // a new object must not grant a second route to the same file's bytes.
  const descriptor = await graffiti.get(url, {}, { session });
  const fake = await graffiti.post(
    {
      value: { ...descriptor.value, kind: "media" },
      channels: [],
    },
    session,
  );
  await expect(graffiti.getMedia(fake.url, {}, { session })).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  await expect(graffiti.deleteMedia(fake.url, session)).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  expect(await graffiti.get(fake.url, {}, { session })).toEqual(fake);
  expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe(
    "old image",
  );
  await graffiti.delete(fake.url, session);
  await graffiti.delete(object.url, session);
  await graffiti.deleteMedia(url, session);
});
