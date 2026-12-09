import { stringEncodersFixtures } from "./fixtures.js";
import { describe, expect, test } from "vitest";
import { randomBytes } from "@noble/hashes/utils.js";

describe.each(stringEncodersFixtures)("String encoding tests ($methods)", ({ create, methods }) => {
  const stringEncoder = create();

  test("Invalid string decoding method", async () => {
    const bytes = randomBytes();
    await expect(() =>
      stringEncoder.encode("invalid-method", bytes),
    ).rejects.toThrow();
  });

  for (const method of methods) {
    describe(`String Encoding Method: ${method}`, () => {
      test("encodes and decodes strings correctly", async () => {
        const bytes = randomBytes();
        const encoded = await stringEncoder.encode(method, bytes);
        const decoded = await stringEncoder.decode(encoded);

        expect(decoded).toEqual(bytes);
        expect(decoded).not.toEqual(randomBytes());
      });
    });
  }
});
