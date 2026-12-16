import { expect, test } from "vitest";
import { stringEncoderTests } from "../../../../tests/index.js";
import { StringEncoder } from "../index.js";

const method = "base64url";
stringEncoderTests(() => new StringEncoder(), method);

test("uses the multibase prefix and unpadded URL-safe alphabet", async () => {
  const encoder = new StringEncoder();
  for (const [bytes, encoded] of [
    [new Uint8Array(), "u"],
    [Uint8Array.of(255), "u_w"],
    [Uint8Array.of(251, 255), "u-_8"],
  ] as const) {
    expect(await encoder.encode(method, bytes)).toBe(encoded);
    expect(await encoder.decode(encoded)).toEqual(bytes);
  }
});

test("rejects an unknown prefix even when the rest is valid base64url", async () => {
  await expect(new StringEncoder().decode("!_w")).rejects.toThrow();
});

test.each(["u_w==", "u/w", "u_ w", "u_x"])(
  "rejects alternative spellings of u_w (%s)",
  async (alias) => {
    await expect(new StringEncoder().decode(alias)).rejects.toThrow();
  },
);
