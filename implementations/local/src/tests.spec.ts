import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
} from "@graffiti-garden/api/tests";
import { expect, test } from "vitest";
import { encode } from "@ipld/dag-cbor";
import { base64 } from "multiformats/bases/base64";
import { GraffitiLocal } from "./index";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { GraffitiLocalObjects } from "./objects";
import { stripGraffitiUrlAddendums } from "./utilities";

const useGraffiti = () => new GraffitiLocal();
const useSession1 = () => ({ actor: "did:example:someone" });
const useSession2 = () => ({ actor: "did:example:someoneelse" });

graffitiCRUDTests(useGraffiti, useSession1, useSession2);
graffitiDiscoverTests(useGraffiti, useSession1, useSession2);

test("accepts layered Graffiti URL addendums for object lookups and deletion", async () => {
  const graffiti = useGraffiti();
  const session = useSession1();
  const object = await graffiti.post(
    { value: { text: "layered URL" }, channels: ["test:addendums"] },
    session,
  );
  const objectUrl = `${object.url}#first.layer=one?second.layer=one%3Ftwo`;
  expect((await graffiti.get({ url: objectUrl }, {}, { session })).url).toBe(object.url);
  expect((await graffiti.delete(objectUrl, session)).url).toBe(object.url);

  expect(stripGraffitiUrlAddendums("https://example.com/image?size=large")).toBe(
    "https://example.com/image?size=large",
  );
  expect(stripGraffitiUrlAddendums("https://example.com/image#preview")).toBe(
    "https://example.com/image#preview",
  );
});

test("stores values with and without byte strings as base64-encoded CBOR", async () => {
  const objects = new GraffitiLocalObjects();
  const db = await objects.db;
  for (const data of [[0, 255], Uint8Array.of(0, 255)]) {
    const value = { data: Array.isArray(data) ? data : new Blob([data]) };
    const { url } = await objects.post({ value, channels: [] }, useSession1());
    expect((await db.get(url)).value).toBe(base64.baseEncode(encode({ data })));
  }
});

test("opens a versioned database for custom names and expires old cursors", async () => {
  const name = `graffitiDb-${crypto.randomUUID()}`;
  const objects = new GraffitiLocalObjects({ pouchDBOptions: { name } });
  const db = await objects.db;
  try {
    expect(db.name).toBe(`${name}-v2`);
    const oldCursor = "discover:" + JSON.stringify({
      channels: [], schema: {}, continueParams: { lastDiscovered: 0, ifModifiedSince: 0 },
    });
    await expect(objects.continueDiscover(oldCursor).next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  } finally {
    await db.destroy();
  }
});
