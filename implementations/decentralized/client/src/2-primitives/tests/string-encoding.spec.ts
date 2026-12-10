import { describe, expect, test } from "vitest";
import { stringEncodersFixtures } from "./fixtures.js";

describe.each(stringEncodersFixtures)("String encoding ($methods)", ({ create, methods }) => {
  test("rejects an unsupported encoding method", async () => {
    await expect(create().encode("unknown-method", Uint8Array.of(1))).rejects.toThrow();
  });

  test("rejects a string without a method prefix", async () => {
    await expect(create().decode("")).rejects.toThrow();
  });

  describe.each(methods)("%s", method => {
    test("another instance can decode empty input and binary data", async () => {
      const writer = create(), reader = create();
      for (const bytes of [new Uint8Array(), Uint8Array.of(1, 0, 128, 255, 2).subarray(1, 4)]) {
        expect(await reader.decode(await writer.encode(method, bytes))).toEqual(bytes);
      }
    });

    test("round-trips a large byte array", async () => {
      const bytes = Uint8Array.from({ length: 256 * 1024 + 1 }, (_, i) => i % 256);
      expect(await create().decode(await create().encode(method, bytes))).toEqual(bytes);
    });
  });
});
