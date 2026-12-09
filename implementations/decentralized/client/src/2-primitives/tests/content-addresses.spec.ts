import { contentAddressesFixtures } from "./fixtures.js";
import { describe, expect, test } from "vitest";
import { randomBytes } from "@noble/hashes/utils.js";

describe.each(contentAddressesFixtures)("Content Address Tests ($methods)", ({ create, methods }) => {
  const contentAddresses = create();

  test("Invalid content address method", async () => {
    const bytes = randomBytes();
    await expect(() =>
      contentAddresses.register("invalid-method", bytes),
    ).rejects.toThrow();
  });

  for (const method of methods) {
    describe(`Content Address Method: ${method}`, () => {
      test("idempotent addresses", async () => {
        const bytes = randomBytes();
        const address1 = await contentAddresses.register(method, bytes);
        const address2 = await contentAddresses.register(method, bytes);
        expect(address1).toEqual(address2);
      });

      test("unique adddresses", async () => {
        const bytes1 = randomBytes();
        const bytes2 = randomBytes();
        const address1 = await contentAddresses.register(method, bytes1);
        const address2 = await contentAddresses.register(method, bytes2);
        expect(address1).not.toEqual(address2);
      });

      test("get method", async () => {
        const bytes = randomBytes();
        const address = await contentAddresses.register(method, bytes);
        const retrievedMethod = await contentAddresses.getMethod(address);
        expect(retrievedMethod).toEqual(method);
      });
    });
  }
});
