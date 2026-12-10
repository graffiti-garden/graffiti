import type { Graffiti, JSONSchema } from "@graffiti-garden/api";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { decode as dagCborDecode } from "@ipld/dag-cbor";
import { expect, test } from "vitest";
import { decentralizedSharedInbox } from "../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { createInboxAdapters } from "../../1-services/src/index.js";
import { GraffitiDecentralized } from "../src/graffiti.js";
import type { RecordKind } from "../src/object-encoding.js";
import { createGraffiti, useProtocolTestEnvironment } from "./environment.js";

const fixture = useProtocolTestEnvironment();

test("accepts layered Graffiti URL addendums for object and media lookups and deletion", async () => {
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const object = await graffiti.post(
    { value: { text: "layered URL" }, channels: [session.actor] },
    session,
  );
  const objectUrl = `${object.url}#first.layer=one?second.layer=one%3Ftwo`;
  expect((await graffiti.get({ url: objectUrl }, {}, { session })).url).toBe(object.url);
  expect((await graffiti.delete(objectUrl, session)).url).toBe(object.url);

  const mediaUrl = await graffiti.postMedia(
    { data: new Blob(["media data"], { type: "text/plain" }), allowed: [] },
    session,
  );
  const layeredMediaUrl = `${mediaUrl}?first.layer=one#second.layer=two?third.layer=three`;
  await expect((await graffiti.getMedia(layeredMediaUrl, {}, { session })).data.text()).resolves.toBe("media data");
  await expect(graffiti.deleteMedia(layeredMediaUrl, session)).resolves.toBeUndefined();
});

test("preserves MIME parameters while matching exact types and wildcards", async () => {
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const original = new Blob(["image"], { type: 'image/png; label="a,b;c"; custom=abcdef' });
  const url = await graffiti.postMedia({ data: original }, session);
  for (const type of ["image/png", "image/*", "*/*"]) {
    const { data } = await graffiti.getMedia(url, { types: [type], maxBytes: 5 }, { session });
    expect(data.type).toBe(original.type);
    expect(await data.text()).toBe("image");
  }
  await graffiti.deleteMedia(url, session);
});

test("encodes the record kind in announcement metadata", async () => {
  const writer = createGraffiti();
  const session = fixture.sessions[0];
  const object = await writer.post({ value: { text: "rollout check" }, channels: [], allowed: [] }, session);
  const { personalInbox } = fixture.sessionMethods.resolveSession(session);
  const endpoint = personalInbox.serviceEndpoint;
  const { results: messages } = await createInboxAdapters().personal(endpoint).query(
    endpoint, { tags: [new TextEncoder().encode(object.url)], schema: {} }, personalInbox.token,
  );
  expect(messages).toHaveLength(1);
  const reference = dagCborDecode<{ objectUrl: string; size: number; metadata: Uint8Array }>(messages[0].body.payload);
  expect(reference.objectUrl).toBe(object.url);
  expect(reference.size).toBeGreaterThan(0);
  const metadata = dagCborDecode(reference.metadata);
  expect(metadata).toHaveProperty("r", 0);
  expect(metadata).not.toHaveProperty("kind");
  const read = createGraffiti().get(object.url, {}, { session });
  await expect(read).resolves.toEqual(object);
  await writer.delete(object.url, session);
});

test("keeps new media records separate from ordinary objects", async () => {
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const url = await graffiti.postMedia({ data: new Blob(["image"]) }, session);
  await expect(graffiti.get(url, {}, { session })).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(graffiti.delete(url, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe("image");
  await graffiti.deleteMedia(url, session);
});

test("accepts legacy records but cannot turn a new post into an alias of old media", async () => {
  // Omit the record kind from both the stored record and its announcement metadata.
  class LegacyWriter extends GraffitiDecentralized {
    protected override postRecord<Schema extends JSONSchema>(
      _kind: RecordKind | undefined,
      ...args: Parameters<typeof Graffiti.prototype.post<Schema>>
    ) {
      return super.postRecord<Schema>(undefined, ...args);
    }
  }
  const legacy = new LegacyWriter({ defaultInboxEndpoints: [decentralizedSharedInbox] });
  const graffiti = createGraffiti();
  const session = fixture.sessions[0];
  const object = await legacy.post({ value: { text: "old note" }, channels: [] }, session);
  const url = await legacy.postMedia({ data: new Blob(["old image"]), allowed: [] }, session);
  expect(await graffiti.get(object.url, {}, { session })).toEqual(object);
  expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe("old image");

  // Legacy backing objects remain accessible. Copying their storage key into
  // a new object must not grant a second route to the same file's bytes.
  const descriptor = await graffiti.get(url, {}, { session });
  const fake = await graffiti.post({
    value: { ...descriptor.value, kind: "media" }, channels: [],
  }, session);
  await expect(graffiti.getMedia(fake.url, {}, { session })).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(graffiti.deleteMedia(fake.url, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect(await graffiti.get(fake.url, {}, { session })).toEqual(fake);
  expect(await (await graffiti.getMedia(url, {}, { session })).data.text()).toBe("old image");
  await graffiti.delete(fake.url, session);
  await graffiti.delete(object.url, session);
  await graffiti.deleteMedia(url, session);
});
