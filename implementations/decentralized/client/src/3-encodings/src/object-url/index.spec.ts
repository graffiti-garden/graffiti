import { expect, test } from "vitest";
import { objectUrlEncoderTests } from "../../tests/index.js";
import { ObjectUrlEncoder } from "./index.js";

objectUrlEncoderTests(() => new ObjectUrlEncoder());

const objectUrls = new ObjectUrlEncoder();

test.each([
  "did:example:a!b~c",
  "did:example:alice/room?name=a%20b",
  "did:example:someone👻",
])("round-trips arbitrary escaped components (%s)", (actor) => {
  const contentAddress = "address:/!~%#😀";
  const url = objectUrls.encode(actor, contentAddress);
  expect(objectUrls.decode(url)).toEqual({ actor, contentAddress });
});

test("escapes reserved characters in both parts of a Graffiti URL", () => {
  const actor = "did:web:example.com/!~?name=a";
  const contentAddress = "content#encoded!~";
  const url = objectUrls.encode(actor, contentAddress);
  expect(url).toBe(
    "graffiti:did!web!example.com~%21%7E%3Fname%3Da:content%23encoded%21%7E",
  );
  expect(objectUrls.decode(url)).toEqual({ actor, contentAddress });
});

test.each([
  "https://example.com/not-an-object-url",
  "graffiti:",
  "graffiti:no-content-address",
  "graffiti:%64id!web!example.com:address",
  "graffiti:did%3Aweb!example.com:address",
  "graffiti:did!web!example.com:%61ddress",
])("rejects an invalid object URL (%s)", (url) => {
  expect(() => objectUrls.decode(url)).toThrow();
});
