import { GraffitiErrorNotFound, GraffitiErrorSchemaMismatch } from "@graffiti-garden/api";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { expect, test, vi } from "vitest";
import {
  postFile, getFile, deleteFile, defineGraffitiGetFile, isMediaAcceptable,
  GraffitiErrorTooLarge, GraffitiErrorNotAcceptable,
} from "../src/index.js";

const graffiti = new GraffitiLocal({ pouchDBOptions: { name: crypto.randomUUID() } });
const alice = { actor: "did:example:alice" };
const bob = { actor: "did:example:bob" };

test("post, read and delete a public Blob", async () => {
  const file = new Blob(["hello"], { type: "text/plain" });
  const url = await postFile(graffiti, { file }, alice);
  const result = await getFile(graffiti, url, {});
  expect(await result.file.text()).toBe("hello");
  expect(result.actor).toBe(alice.actor);
  expect(result.allowed).toBeUndefined();
  await deleteFile(graffiti, url, alice);
  await expect(getFile(graffiti, url, {})).rejects.toThrow(GraffitiErrorNotFound);
});

test("private files use ordinary Graffiti access and masking", async () => {
  const file = new Blob(["private"]);
  const allowed = [bob.actor, "did:example:carol"];
  const url = await postFile(graffiti, { file, allowed }, alice);
  expect((await getFile(graffiti, url, {}, alice)).allowed).toEqual(allowed);
  expect((await getFile(graffiti, url, {}, { session: bob })).allowed).toEqual([bob.actor]);
  await expect(getFile(graffiti, url, {})).rejects.toThrow(GraffitiErrorNotFound);

  const personal = await postFile(graffiti, { file, allowed: [] }, alice);
  await expect(getFile(graffiti, personal, {}, bob)).rejects.toThrow(GraffitiErrorNotFound);
});

test("accept matches MIME types and wildcards independently of the byte limit", async () => {
  const file = new Blob(["abc"], { type: "text/plain; charset=utf-8" });
  const url = await postFile(graffiti, { file }, alice);
  for (const types of [["TEXT/PLAIN"], ["image/*", "text/*"], ["*/*"]]) {
    const result = await getFile(graffiti, url, { types, maxBytes: 3 });
    expect(result.file.type).toBe(file.type);
  }
  await expect(getFile(graffiti, url, { types: ["image/*"] })).rejects.toThrow(GraffitiErrorNotAcceptable);
  await expect(getFile(graffiti, url, { maxBytes: 2 })).rejects.toThrow(GraffitiErrorTooLarge);
  await expect(getFile(graffiti, url, { maxBytes: 0.5 })).rejects.toThrow(TypeError);
});

test("a malformed MIME type cannot match by prefix", async () => {
  expect(isMediaAcceptable("image/png/extra", ["image/png"])).toBe(false);
  expect(isMediaAcceptable("image/png", ["image/png/extra"])).toBe(false);

  // Ordinary posts can contain a type that a Blob would discard.
  const { url } = await graffiti.post({
    value: { file: new Blob(), type: "image/png;\ninvalid" },
    channels: [],
  }, alice);
  await expect(getFile(graffiti, url, { types: ["image/png"] })).rejects.toThrow(GraffitiErrorNotAcceptable);
});

test("the URL points to one ordinary object with bytes and the exact MIME type", async () => {
  const file = new File([new Uint8Array(65536)], "private.txt", { type: 'text/plain; name="a,b"' });
  const url = await postFile(graffiti, { file }, alice);
  const object = await graffiti.get(url, {}, { session: alice });
  expect(object.channels).toEqual([]);
  expect(object.value).toMatchObject({ type: file.type, file: expect.any(Blob) });
  const { file: received } = await getFile(graffiti, url, { types: ["text/*"] });
  expect(received).toBeInstanceOf(Blob);
  expect(received).not.toHaveProperty("name");
  expect(received.type).toBe(file.type);
  expect(received.size).toBe(file.size);
  await expect(getFile(graffiti, url, {}, { maxSize: file.size })).rejects.toThrow(GraffitiErrorNotFound);
});

test("a link to an unrelated post cannot delete it as a file", async () => {
  const { url } = await graffiti.post({ value: { text: "Keep me" }, channels: [] }, alice);
  await expect(deleteFile(graffiti, url, alice)).rejects.toThrow(GraffitiErrorSchemaMismatch);
  expect((await graffiti.get(url, {})).value).toEqual({ text: "Keep me" });
});

test("post and delete report storage failures to the caller", async () => {
  const file = new Blob(["test"]);
  const url = await postFile(graffiti, { file }, alice);
  vi.spyOn(graffiti, "flush").mockRejectedValue(new Error("Offline"));
  await expect(postFile(graffiti, { file }, alice)).rejects.toThrow("Offline");
  await expect(deleteFile(graffiti, url, alice)).rejects.toThrow("Offline");
});

defineGraffitiGetFile(graffiti);

test("the element reads private files, updates alt in place and releases the URL", async () => {
  const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], {
    type: "image/svg+xml",
  });
  const element = document.createElement("graffiti-get-file");
  element.url = await postFile(graffiti, { file, allowed: [bob.actor] }, alice);
  element.accept = { types: ["image/*"], maxBytes: file.size };
  element.session = bob;
  element.setAttribute("alt", "A tiny square");
  element.setAttribute("width", "100");
  document.body.append(element);
  const image = await vi.waitUntil(() => element.querySelector("img"));
  await image.decode();
  expect(image.alt).toBe("A tiny square");
  expect(image.width).toBe(100);
  element.setAttribute("alt", "");
  expect(image.alt).toBe("");
  const src = image.src;
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  element.remove();
  expect(revoke).toHaveBeenCalledWith(src);
});

test("an HTML file stays sandboxed and changing accept removes rejected content", async () => {
  const file = new Blob(["<p>Hello</p>"], { type: "text/html; charset=utf-8" });
  const element = document.createElement("graffiti-get-file");
  element.url = await postFile(graffiti, { file }, alice);
  element.setAttribute("accept", "image/*, text/html, audio/*");
  element.setAttribute("title", "Greeting");
  element.setAttribute("sandbox", "allow-scripts");
  document.body.append(element);
  const frame = await vi.waitUntil(() => element.querySelector("iframe"));
  expect(frame.title).toBe("Greeting");
  expect(frame.getAttribute("sandbox")).toBe("");
  const error = new Promise(resolve => element.addEventListener("error", resolve, { once: true }));
  element.setAttribute("accept", "image/*");
  expect(await error).toMatchObject({ detail: expect.any(GraffitiErrorNotAcceptable) });
  expect(element.firstElementChild).toBeNull();
  element.remove();
});
