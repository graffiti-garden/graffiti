import { expect, test } from "vitest";
import { StringEncoder, STRING_ENCODER_METHOD_BASE64URL } from "../index.js";

test("uses the multibase prefix and unpadded URL-safe alphabet", async () => {
  const encoder = new StringEncoder();
  for (const [bytes, encoded] of [
    [new Uint8Array(), "u"],
    [Uint8Array.of(255), "u_w"],
    [Uint8Array.of(251, 255), "u-_8"],
  ] as const) {
    expect(await encoder.encode(STRING_ENCODER_METHOD_BASE64URL, bytes)).toBe(encoded);
    expect(await encoder.decode(encoded)).toEqual(bytes);
  }
});

test("rejects an unknown prefix even when the rest is valid base64url", async () => {
  await expect(new StringEncoder().decode("!_w")).rejects.toThrow();
});
