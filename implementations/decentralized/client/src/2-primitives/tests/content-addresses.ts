import { describe, expect, it } from "vitest";
import type { ContentAddresses } from "../index.js";

export const contentAddressesTests = (
  useContentAddresses: () => ContentAddresses,
  method: string,
) => {
  describe.concurrent(`Content addresses (${method})`, () => {
    it("rejects an unsupported hash method", async () => {
      await expect(
        useContentAddresses().register("unknown-method", Uint8Array.of(1)),
      ).rejects.toThrow();
    });

    it("rejects an address without a method", async () => {
      await expect(useContentAddresses().getMethod(new Uint8Array())).rejects.toThrow();
    });

    it("gives equal byte sequences the same address across instances", async () => {
      const bytes = Uint8Array.of(0, 128, 255, 1).subarray(1, 3);
      const address = await useContentAddresses().register(method, bytes);
      expect(await useContentAddresses().register(method, bytes.slice())).toEqual(
        address,
      );
    });

    it("changes the address when one bit changes", async () => {
      const addresses = useContentAddresses();
      const original = await addresses.register(method, Uint8Array.of(0, 128));
      expect(await addresses.register(method, Uint8Array.of(0, 129))).not.toEqual(
        original,
      );
    });

    it("identifies the method from the address, even for empty data", async () => {
      const address = await useContentAddresses().register(method, new Uint8Array());
      expect(await useContentAddresses().getMethod(address.slice())).toBe(method);
    });
  });
};
