import { describe, expect, it } from "vitest";
import type { StringEncoder } from "../index.js";

export const stringEncoderTests = (
  useStringEncoder: () => StringEncoder,
  method: string,
) => {
  describe.concurrent(`String encoding (${method})`, () => {
    it("rejects an unsupported encoding method", async () => {
      await expect(
        useStringEncoder().encode("unknown-method", Uint8Array.of(1)),
      ).rejects.toThrow();
    });

    it("rejects a string without a method prefix", async () => {
      await expect(useStringEncoder().decode("")).rejects.toThrow();
    });

    it("lets another instance decode empty input and binary data", async () => {
      const writer = useStringEncoder();
      const reader = useStringEncoder();
      for (const bytes of [
        new Uint8Array(),
        Uint8Array.of(1, 0, 128, 255, 2).subarray(1, 4),
      ]) {
        expect(await reader.decode(await writer.encode(method, bytes))).toEqual(bytes);
      }
    });

    it("round-trips a large byte array", async () => {
      const bytes = Uint8Array.from({ length: 256 * 1024 + 1 }, (_, i) => i % 256);
      const encoded = await useStringEncoder().encode(method, bytes);
      expect(await useStringEncoder().decode(encoded)).toEqual(bytes);
    });
  });
};
