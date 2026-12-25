import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { personalChannelMasksTests } from "../../../../tests/index.js";
import { PersonalChannelMasks } from "../index.js";

const method = "hmac:sha2-256";
personalChannelMasksTests(() => new PersonalChannelMasks(), method);

const masks = new PersonalChannelMasks();
const mask = hexToBytes(
  "0112d2224fe53da1143b35fa45ad0b1910ffbe13540732f753a130d3475e3ddf9155",
);

test("writes and reads the HMAC method of a v1 personal channel identifier", async () => {
  expect(await masks.mask(method, "did:example:alice", "garden")).toEqual(mask);
  expect(await masks.getMethod(mask)).toBe(method);
});

test("rejects an unknown method or an incorrectly sized tag", async () => {
  for (const invalid of [
    mask.with(0, 0xff),
    mask.with(1, 0xff),
    mask.subarray(0, -1),
    Uint8Array.of(...mask, 0),
  ]) {
    await expect(masks.getMethod(invalid)).rejects.toThrow();
  }
});
