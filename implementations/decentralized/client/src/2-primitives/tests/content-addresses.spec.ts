import { describe, expect, test } from "vitest";
import { contentAddressesFixtures } from "./fixtures.js";

describe.each(contentAddressesFixtures)("Content addresses ($methods)", ({ create, methods }) => {
  test("rejects an unsupported hash method", async () => {
    await expect(create().register("unknown-method", Uint8Array.of(1))).rejects.toThrow();
  });

  test("rejects an address without a method", async () => {
    await expect(create().getMethod(new Uint8Array())).rejects.toThrow();
  });

  describe.each(methods)("%s", method => {
    test("equal byte sequences have the same address", async () => {
      const bytes = Uint8Array.of(0, 128, 255, 1).subarray(1, 3);
      expect(await create().register(method, bytes)).toEqual(await create().register(method, bytes.slice()));
    });

    test("changing one bit changes the address", async () => {
      const addresses = create();
      expect(await addresses.register(method, Uint8Array.of(0, 128)))
        .not.toEqual(await addresses.register(method, Uint8Array.of(0, 129)));
    });

    test("the address itself identifies the method, even for empty data", async () => {
      const address = await create().register(method, new Uint8Array());
      expect(await create().getMethod(address.slice())).toBe(method);
    });
  });
});
