import { GraffitiErrorSchemaMismatch } from "@graffiti-garden/api";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { beforeAll, expect, expectTypeOf, test, vi } from "vitest";
import { defineGraffitiFile, fileSchema } from "../src/index.js";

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

function image(width = 1) {
  return new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="1"/>'], {
    type: "image/svg+xml",
  });
}

async function readFile(file: Blob) {
  return graffiti.get(await fileUrl(file), fileSchema());
}

const earlyElement = document.createElement("graffiti-file");
beforeAll(async () => {
  earlyElement.object = await readFile(image());
  defineGraffitiFile();
});

test("an object set before registration can be displayed and cleared", async () => {
  defineGraffitiFile();
  const img = document.createElement("img");
  earlyElement.append(img);
  document.body.append(earlyElement);
  await img.decode();
  expect(img.naturalWidth).toBe(1);

  earlyElement.object = null;
  expect(img.hasAttribute("src")).toBe(false);
  earlyElement.remove();
});

test("a preview and download share one browser URL for the retrieved object", async () => {
  const url = await fileUrl(image(), [bob.actor]);
  const object = await graffiti.get(url, fileSchema(["image/*"]), { session: bob });
  const element = document.createElement("graffiti-file");
  const img = document.createElement("img");
  img.alt = "A tiny square";
  element.append(img);
  element.object = object;
  document.body.append(element);
  await img.decode();
  const src = img.src;
  expect(img.alt).toBe("A tiny square");
  expect((await fetch(src)).headers.get("Content-Type")).toBe("image/svg+xml");

  const link = document.createElement("a");
  link.download = "square.svg";
  element.append(link);
  await vi.waitUntil(() => link.href === src);
  element.setAttribute("attribute", "href");
  await vi.waitUntil(() => !img.hasAttribute("src"));
  expect(link.href).toBe(src);
  element.removeAttribute("attribute");
  await vi.waitUntil(() => img.src === src);
  img.remove();
  await vi.waitUntil(() => !img.hasAttribute("src"));
  expect(link.href).toBe(src);

  const revoke = vi.spyOn(URL, "revokeObjectURL");
  element.remove();
  expect(link.hasAttribute("href")).toBe(false);
  expect(revoke).toHaveBeenCalledWith(src);
});

test("replacing or clearing the object releases its URL and keeps the children", async () => {
  const element = document.createElement("graffiti-file");
  const img = document.createElement("img");
  element.append(img);
  document.body.append(element);
  const revoke = vi.spyOn(URL, "revokeObjectURL");

  element.object = await readFile(image());
  await img.decode();
  const first = img.src;
  element.object = await readFile(image(2));
  await img.decode();
  expect(img.naturalWidth).toBe(2);
  expect(revoke).toHaveBeenCalledWith(first);
  const second = img.src;
  element.object = undefined;
  expect(img.hasAttribute("src")).toBe(false);
  expect(revoke).toHaveBeenCalledWith(second);
  expect(element.firstElementChild).toBe(img);
  element.remove();
});

test("nested files supply a video and its poster independently", async () => {
  const movie = document.createElement("graffiti-file");
  const cover = document.createElement("graffiti-file");
  cover.setAttribute("attribute", "poster");
  const video = document.createElement("video");
  video.preload = "none";
  cover.append(video);
  movie.append(cover);
  document.body.append(movie);

  movie.object = await readFile(new Blob(["movie"], { type: "video/webm" }));
  cover.object = await readFile(image());
  const { src, poster } = video;
  expect(await (await fetch(src)).text()).toBe("movie");
  expect((await fetch(poster)).headers.get("Content-Type")).toBe("image/svg+xml");

  const revoke = vi.spyOn(URL, "revokeObjectURL");
  cover.object = await readFile(image(2));
  expect(video.poster).not.toBe(poster);
  expect(revoke).toHaveBeenCalledWith(poster);
  cover.object = null;
  expect(video.hasAttribute("poster")).toBe(false);
  expect(revoke).not.toHaveBeenCalledWith(src);
  expect(video.src).toBe(src);
  movie.remove();
});

test("HTML requires a sandboxed iframe", async () => {
  const element = document.createElement("graffiti-file");
  element.object = await readFile(new Blob(["<p>Hello</p>"], { type: "text/html; charset=utf-8" }));
  const frame = document.createElement("iframe");
  const link = document.createElement("a");
  element.append(frame, link);
  document.body.append(element);
  expect(frame.hasAttribute("src")).toBe(false);
  expect(link.hasAttribute("href")).toBe(false);

  frame.setAttribute("sandbox", "allow-same-origin");
  await vi.waitUntil(() => frame.contentDocument?.body?.textContent === "Hello");
  frame.setAttribute("sandbox", "");
  await vi.waitUntil(() => frame.contentDocument === null);
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  await vi.waitUntil(() => !frame.hasAttribute("src"));
  element.remove();
});
