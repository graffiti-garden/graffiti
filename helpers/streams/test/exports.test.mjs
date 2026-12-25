import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

function checkExports(streaming) {
  assert.equal(typeof streaming.postStream, "function");
  assert.equal(typeof streaming.discoverStreams, "function");
}

// Exercise the package exports before the browser suite aliases the browser bundle.
test("ESM loads without browser globals", async () => {
  checkExports(await import("@graffiti-garden/helper-streams"));
});

test("CommonJS loads without browser globals", () => {
  checkExports(createRequire(import.meta.url)("@graffiti-garden/helper-streams"));
});
