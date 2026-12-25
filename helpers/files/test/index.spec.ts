import { GraffitiErrorNotFound, GraffitiErrorSchemaMismatch } from "@graffiti-garden/api";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { expect, test, vi } from "vitest";
import {
  postFile, getFile, sizeOfFile, defineGraffitiFile, isMediaAcceptable,
  GraffitiErrorNotAcceptable, type GraffitiFile,
} from "../src/index.js";

const graffiti = new GraffitiLocal({ pouchDBOptions: { name: crypto.randomUUID() } });
const alice = { actor: "did:example:alice" };
const bob = { actor: "did:example:bob" };

async function expectFile(result: GraffitiFile, original: Blob, allowed?: string[]) {
  expect(await result.file.arrayBuffer()).toEqual(await original.arrayBuffer());
  expect(result.file.type).toBe(original.type);
  expect(result.actor).toBe(alice.actor);
  expect(result.allowed).toEqual(allowed);
}

test("post, read and delete a public Blob", async () => {
  const file = new Blob(["hello"], { type: "text/plain" });
  const url = await postFile(graffiti, { file }, alice);
  expect(URL.canParse(url)).toBe(true);
  await expectFile(await getFile(graffiti, url), file);
  await graffiti.delete(url, alice);
  await expect(getFile(graffiti, url)).rejects.toThrow(GraffitiErrorNotFound);
});

test("rejects malformed file URLs, allowed actors and session actors", async () => {
  const invalid = "not a URL";
  const file = new Blob();
  await expect(getFile(graffiti, invalid)).rejects.toThrow();
  await expect(postFile(graffiti, { file, allowed: [invalid] }, alice)).rejects.toThrow();
  await expect(postFile(graffiti, { file }, { actor: invalid })).rejects.toThrow();
});

test("only the owner can read a file with an empty allowed list", async () => {
  const file = new Blob(["personal"], { type: "text/plain" });
  const url = await postFile(graffiti, { file, allowed: [] }, alice);
  await expectFile(await getFile(graffiti, url, [], { session: alice }), file, []);
  await expect(getFile(graffiti, url, [], { session: bob })).rejects.toThrow(GraffitiErrorNotFound);
  await expect(getFile(graffiti, url)).rejects.toThrow(GraffitiErrorNotFound);
});

test("allowed readers see the file and only their own entry in the allowed list", async () => {
  const file = new Blob(["private"], { type: "text/plain" });
  const allowed = [bob.actor, "did:example:carol"];
  const url = await postFile(graffiti, { file, allowed }, alice);
  await expectFile(await getFile(graffiti, url, [], { session: alice }), file, allowed);
  await expectFile(await getFile(graffiti, url, [], { session: bob }), file, [bob.actor]);
  await expect(getFile(graffiti, url)).rejects.toThrow(GraffitiErrorNotFound);
});

test("accepts a positional session and layered Graffiti URL addendums", async () => {
  const file = new Blob(["private"]);
  const url = await postFile(graffiti, { file, allowed: [] }, alice);
  const layered = `${url}?first.layer=one#second.layer=two?third.layer=three`;
  await expectFile(await getFile(graffiti, layered, undefined, alice), file, []);
  await graffiti.delete(layered, alice);
  await expect(getFile(graffiti, url, [], alice)).rejects.toThrow(GraffitiErrorNotFound);
});

test("omitting types and passing an empty list both accept an untyped file", async () => {
  const file = new Blob(["untyped"]);
  const url = await postFile(graffiti, { file }, alice);
  await expectFile(await getFile(graffiti, url), file);
  await expectFile(await getFile(graffiti, url, undefined), file);
  await expectFile(await getFile(graffiti, url, []), file);
  await expect(getFile(graffiti, url, ["image/*"])).rejects.toThrow(GraffitiErrorNotAcceptable);
});

test("matches exact types and wildcards while preserving MIME parameters", async () => {
  const file = new Blob(["abc"], { type: 'text/plain; label="a,b;c"; charset=utf-8' });
  const url = await postFile(graffiti, { file }, alice);
  for (const types of [["TEXT/PLAIN"], ["image/*", "text/*"], ["*/*"]]) {
    await expectFile(await getFile(graffiti, url, types), file);
  }
  await expect(getFile(graffiti, url, ["image/*"])).rejects.toThrow(GraffitiErrorNotAcceptable);
});

test("sizeOfFile measures the same object as postFile, including its metadata", async () => {
  const file = new Blob(["abc"], { type: "text/plain" });
  const allowed = [bob.actor, "did:example:carol"];
  const input = { file, allowed };
  const bound = await sizeOfFile(graffiti, input, alice);
  const url = await postFile(graffiti, input, alice);
  const { value, channels } = await graffiti.get(url, {}, alice);
  const object = { value, channels, allowed };
  expect(bound).toBe(await graffiti.sizeOf(object, alice));
  expect(await sizeOfFile(graffiti, input)).toBe(await graffiti.sizeOf(object));
});

test("maxSize includes the whole object visible to the reader", async () => {
  const file = new Blob([], { type: "text/plain" });
  const url = await postFile(graffiti, { file, allowed: [bob.actor, "did:example:carol"] }, alice);
  const maxSize = await graffiti.sizeOf(await graffiti.get(url, {}, bob));
  await expectFile(await getFile(graffiti, url, [], { session: bob, maxSize }), file, [bob.actor]);
  await expect(getFile(graffiti, url, [], { session: bob, maxSize: maxSize - 1 }))
    .rejects.toThrow(GraffitiErrorNotFound);
});

test("a malformed MIME type cannot match by prefix", async () => {
  expect(isMediaAcceptable("image/png/extra", ["image/png"])).toBe(false);
  expect(isMediaAcceptable("image/png", ["image/png/extra"])).toBe(false);

  // Ordinary posts can contain a type that a Blob would discard.
  const { url } = await graffiti.post({
    value: { file: new Blob(), type: "image/png;\ninvalid" },
    channels: [],
  }, alice);
  await expect(getFile(graffiti, url, ["image/png"])).rejects.toThrow(GraffitiErrorNotAcceptable);
});

test("the URL points to one ordinary object with bytes and the exact MIME type", async () => {
  const file = new File([new Uint8Array(65536)], "private.txt", { type: 'text/plain; name="a,b"' });
  const url = await postFile(graffiti, { file }, alice);
  const object = await graffiti.get(url, {}, { session: alice });
  expect(object.channels).toEqual([]);
  expect(object.value).toMatchObject({ type: file.type, file: expect.any(Blob) });
  const { file: received } = await getFile(graffiti, url, ["text/*"]);
  expect(received).toBeInstanceOf(Blob);
  expect(received).not.toHaveProperty("name");
  expect(received.type).toBe(file.type);
  expect(received.size).toBe(file.size);
  await expect(getFile(graffiti, url, [], { maxSize: file.size })).rejects.toThrow(GraffitiErrorNotFound);
});

test("getFile rejects an unrelated post", async () => {
  const { url } = await graffiti.post({ value: { text: "Keep me" }, channels: [] }, alice);
  await expect(getFile(graffiti, url)).rejects.toThrow(GraffitiErrorSchemaMismatch);
});

test("postFile leaves flushing to the caller", async () => {
  const flush = vi.spyOn(graffiti, "flush");
  await postFile(graffiti, { file: new Blob(["test"]) }, alice);
  expect(flush).not.toHaveBeenCalled();
});

const earlyElement = document.createElement("graffiti-file");
earlyElement.session = alice;
defineGraffitiFile(graffiti);

test("registering again keeps the first Graffiti instance", async () => {
  defineGraffitiFile(graffiti);
  defineGraffitiFile(new GraffitiLocal());

  const element = document.createElement("graffiti-file");
  element.url = await postFile(graffiti, { file: new Blob(["test"]) }, alice);
  document.body.append(element);
  await vi.waitUntil(() => element.querySelector("a"));
  element.remove();
});

test("clearing a session set before registration removes the private file", async () => {
  const element = earlyElement;
  element.url = await postFile(graffiti, { file: new Blob(["private"]), allowed: [] }, alice);
  document.body.append(element);
  await vi.waitUntil(() => element.querySelector("a"));

  const error = new Promise(resolve => element.addEventListener("error", resolve, { once: true }));
  element.session = null;
  expect(element.firstElementChild).toBeNull();
  await expect(error).resolves.toMatchObject({ detail: expect.any(GraffitiErrorNotFound) });
  element.remove();
});

test("an empty accept attribute and an empty list both accept any file", async () => {
  const element = document.createElement("graffiti-file");
  element.url = await postFile(graffiti, { file: new Blob(["untyped"]) }, alice);
  element.setAttribute("accept", "");
  expect(element.accept).toEqual([]);
  document.body.append(element);
  await vi.waitUntil(() => element.querySelector("a"));

  const error = new Promise(resolve => element.addEventListener("error", resolve, { once: true }));
  element.accept = ["image/png/extra"];
  await expect(error).resolves.toMatchObject({ detail: expect.any(GraffitiErrorNotAcceptable) });

  element.accept = [];
  await vi.waitUntil(() => element.querySelector("a"));
  element.remove();
});

test("the element reads again when its size limit changes", async () => {
  const element = document.createElement("graffiti-file");
  element.url = await postFile(graffiti, { file: new Blob(["abc"]) }, alice);
  const size = await graffiti.sizeOf(await graffiti.get(element.url, {}));
  element.setAttribute("max-size", String(size - 1));
  const error = new Promise(resolve => element.addEventListener("error", resolve, { once: true }));
  document.body.append(element);
  await expect(error).resolves.toMatchObject({ detail: expect.any(GraffitiErrorNotFound) });

  element.maxSize = size;
  await vi.waitUntil(() => element.querySelector("a"));
  expect(element.getAttribute("max-size")).toBe(String(size));
  element.remove();
});

test("the element forwards attributes and updates a private image in place", async () => {
  const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'], {
    type: "image/svg+xml",
  });
  const element = document.createElement("graffiti-file");
  element.url = await postFile(graffiti, { file, allowed: [bob.actor] }, alice);
  element.accept = ["image/*"];
  element.maxSize = 1_000_000;
  element.session = bob;
  element.refresh = true;
  element.id = "photo";
  element.setAttribute("onclick", "");
  element.setAttribute("src", "data:,other");
  element.setAttribute("alt", "A tiny square");
  element.setAttribute("width", "100");
  element.setAttribute("fetchpriority", "high");
  element.dataset.credit = "Alice";
  document.body.append(element);
  const image = await vi.waitUntil(() => element.querySelector("img"));
  expect(image.src).toMatch(/^blob:/);
  await image.decode();
  expect(image.alt).toBe("A tiny square");
  expect(image.width).toBe(100);
  expect(image.getAttribute("fetchpriority")).toBe("high");
  expect(image.dataset.credit).toBe("Alice");
  for (const name of ["url", "accept", "max-size", "refresh", "id", "onclick"]) {
    expect(image.hasAttribute(name)).toBe(false);
  }

  const src = image.src;
  element.setAttribute("srcset", "data:,other");
  element.setAttribute("alt", "");
  element.dataset.credit = "Bob";
  element.removeAttribute("fetchpriority");
  element.setAttribute("aria-details", "description");
  await Promise.resolve();
  expect(image.hasAttribute("srcset")).toBe(false);
  expect(image.alt).toBe("");
  expect(image.dataset.credit).toBe("Bob");
  expect(image.hasAttribute("fetchpriority")).toBe(false);
  expect(image.getAttribute("aria-details")).toBe("description");
  expect(element.firstElementChild).toBe(image);
  expect(image.src).toBe(src);

  const revoke = vi.spyOn(URL, "revokeObjectURL");
  element.remove();
  expect(revoke).toHaveBeenCalledWith(src);
});

test("an HTML file honors iframe attributes and changing accept removes rejected content", async () => {
  const file = new Blob(["<p>Hello</p>"], { type: "text/html; charset=utf-8" });
  const element = document.createElement("graffiti-file");
  element.url = await postFile(graffiti, { file }, alice);
  element.setAttribute("accept", "image/*, text/html, audio/*");
  element.setAttribute("srcdoc", "Other content");
  element.setAttribute("title", "Greeting");
  element.setAttribute("sandbox", "allow-same-origin");
  const get = vi.spyOn(graffiti, "get");
  document.body.append(element);
  const frame = await vi.waitUntil(() => element.querySelector("iframe"));
  expect(frame.hasAttribute("srcdoc")).toBe(false);
  expect(frame.title).toBe("Greeting");
  // Only a same-origin document is accessible through contentDocument.
  await vi.waitUntil(() => frame.contentDocument?.body?.textContent === "Hello");
  element.removeAttribute("sandbox");
  await vi.waitUntil(() => frame.contentDocument === null);
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(get).toHaveBeenCalledTimes(1);

  const error = new Promise(resolve => element.addEventListener("error", resolve, { once: true }));
  element.setAttribute("accept", "image/*");
  expect(await error).toMatchObject({ detail: expect.any(GraffitiErrorNotAcceptable) });
  expect(element.firstElementChild).toBeNull();

  element.remove();
});
