import { GraffitiErrorSchemaMismatch } from "@graffiti-garden/api";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { expect, expectTypeOf, test } from "vitest";
import { fileObjectUrl, fileSchema } from "../src/index.js";

const graffiti = new GraffitiLocal({ pouchDBOptions: { name: crypto.randomUUID() } });
const alice = { actor: "did:example:alice" };
const bob = { actor: "did:example:bob" };

async function fileUrl(file: Blob, allowed?: string[]) {
  const object = { value: { file, type: file.type }, channels: [], allowed };
  const { url } = await graffiti.post(object, alice);
  return url;
}

test("get reads the file bytes, MIME type and any additional metadata", async () => {
  const file = new File(["hello"], "private.txt", { type: "text/plain" });
  const { url } = await graffiti.post({
    value: { file, type: file.type, title: "Greeting" },
    channels: [],
  }, alice);

  const { value } = await graffiti.get(url, fileSchema(["text/*"]));
  expectTypeOf(value.file).toEqualTypeOf<Blob>();
  expectTypeOf(value.type).toEqualTypeOf<string>();
  expect(await value.file.text()).toBe("hello");
  expect(value.file).not.toHaveProperty("name");
  expect(value.type).toBe(file.type);
  expect(value.title).toBe("Greeting");
});

test("fileSchema requires both the bytes and a string type", async () => {
  for (const value of [
    { file: new Blob() },
    { type: "image/png" },
    { file: "image.png", type: "image/png" },
    { file: new Blob(), type: 1 },
  ]) {
    const { url } = await graffiti.post({ value, channels: [] }, alice);
    await expect(graffiti.get(url, fileSchema())).rejects.toThrow(GraffitiErrorSchemaMismatch);
  }
});

test("omitting types and passing an empty list both accept an untyped file", async () => {
  const url = await fileUrl(new Blob(["untyped"]));
  for (const schema of [fileSchema(), fileSchema([])]) {
    const { value } = await graffiti.get(url, schema);
    expect(value.type).toBe("");
  }
  await expect(graffiti.get(url, fileSchema(["image/*"]))).rejects.toThrow(GraffitiErrorSchemaMismatch);
});

test("matches exact types and wildcards while preserving MIME parameters", async () => {
  const file = new Blob(["abc"], { type: 'text/plain; label="a,b;c"; charset=utf-8' });
  const url = await fileUrl(file);
  for (const types of [["TEXT/PLAIN"], ["image/*", "text/*"], ["*/*"]]) {
    const { value } = await graffiti.get(url, fileSchema(types));
    expect(value.type).toBe(file.type);
  }
  await expect(graffiti.get(url, fileSchema(["image/*"]))).rejects.toThrow(GraffitiErrorSchemaMismatch);
});

test("MIME types match literally, regardless of case", async () => {
  const { url } = await graffiti.post({
    value: { file: new Blob(), type: "IMAGE/SVG+XML" },
    channels: [],
  }, alice);
  await graffiti.get(url, fileSchema(["image/svg+xml"]));
  for (const type of ["image/svg.xml", "image/.*", "image/(.*)", "image/["]) {
    await expect(graffiti.get(url, fileSchema([type]))).rejects.toThrow(GraffitiErrorSchemaMismatch);
  }
});

test("a malformed MIME type cannot match by prefix", async () => {
  for (const [type, accept] of [
    ["image/png/extra", "image/png"],
    ["image/png/extra", "image/*"],
    ["image/png", "image/png/extra"],
    // Ordinary posts can contain a type that a Blob would discard.
    ["image/png;\ninvalid", "image/png"],
  ]) {
    const { url } = await graffiti.post({ value: { file: new Blob(), type }, channels: [] }, alice);
    await expect(graffiti.get(url, fileSchema([accept]))).rejects.toThrow(GraffitiErrorSchemaMismatch);
  }
});

test("discover can combine fileSchema with another schema", async () => {
  for (const [type, session] of [
    ["image/png", alice],
    ["text/plain", alice],
    ["image/png", bob],
  ] as const) {
    const file = new Blob([session.actor], { type });
    await graffiti.post({ value: { file, type }, channels: ["gallery"] }, session);
  }

  const schema = {
    allOf: [fileSchema(["image/*"]), { properties: { actor: { const: alice.actor } } }],
  } as const;
  const matches = [];
  for await (const result of graffiti.discover(["gallery"], schema)) {
    if (result.error) throw result.error;
    if (result.tombstone) continue;
    const { file, type } = result.object.value;
    matches.push([await file.text(), type]);
  }
  expect(matches).toEqual([[alice.actor, "image/png"]]);
});

test("a preview and download share a browser URL for the same file", async () => {
  const image = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], {
    type: "image/svg+xml",
  });
  const url = await fileUrl(image, [bob.actor]);
  const object = await graffiti.get(url, fileSchema(["image/*"]), { session: bob });
  const img = new Image();
  img.src = fileObjectUrl(object);
  await img.decode();
  expect(img.naturalWidth).toBe(1);

  const link = document.createElement("a");
  link.href = fileObjectUrl({ ...object, value: { ...object.value } });
  expect(link.href).toBe(img.src);
  const response = await fetch(link.href);
  expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
  expect(await response.text()).toBe(await object.value.file.text());
});

test("the same Blob can be displayed with different MIME types", async () => {
  const url = await fileUrl(new Blob(["{}"], { type: "text/plain" }));
  const object = await graffiti.get(url, fileSchema());
  const json = { ...object, value: { ...object.value, type: "application/json" } };
  const textUrl = fileObjectUrl(object);
  const jsonUrl = fileObjectUrl(json);
  expect((await fetch(textUrl)).headers.get("Content-Type")).toBe("text/plain");
  expect((await fetch(jsonUrl)).headers.get("Content-Type")).toBe("application/json");
  expect(fileObjectUrl(object)).toBe(textUrl);
  expect(fileObjectUrl(json)).toBe(jsonUrl);
});

test("there is no browser URL while loading or when the object is unavailable", () => {
  expect(fileObjectUrl(undefined)).toBeUndefined();
  expect(fileObjectUrl(null)).toBeUndefined();
});
