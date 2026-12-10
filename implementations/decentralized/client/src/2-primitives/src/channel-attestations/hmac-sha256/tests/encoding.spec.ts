import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { ChannelAttestations, CHANNEL_ATTESTATION_METHOD_HMAC_SHA256 } from "../index.js";

const primitive = new ChannelAttestations();
const mask = hexToBytes("011220" + "07".repeat(32) + "9f484760f982af2b1c35180c61035040ce0b126946c88df40c673f23986a3bb3");

test("reads the HMAC-SHA256 prefix, salt and commitments from one byte string", async () => {
  expect(await primitive.match(mask, "did:example:alice", ["home", "work"])).toEqual(["work"]);
  const otherSalt = mask.slice();
  otherSalt[3] ^= 1;
  expect(await primitive.match(otherSalt, "did:example:alice", ["work"])).toEqual([]);
});

test("rejects a truncated salt, partial commitment, or unknown method", async () => {
  const unknown = mask.slice();
  unknown[0] = 0xff;
  for (const invalid of [mask.subarray(0, 34), mask.subarray(0, -1), unknown]) {
    await expect(primitive.match(invalid, "alice", [])).rejects.toThrow();
  }
});

test("writes the method prefix, fresh salt, and sorted commitments", async () => {
  const a = await primitive.attest(CHANNEL_ATTESTATION_METHOD_HMAC_SHA256, "alice", ["a", "b", "a"]);
  const b = await primitive.attest(CHANNEL_ATTESTATION_METHOD_HMAC_SHA256, "alice", ["a", "b"]);
  expect([...a.subarray(0, 3)]).toEqual([1, 0x12, 32]);
  expect(a.length).toBe(3 + 32 + 2 * 32);
  expect(a.subarray(3, 35)).not.toEqual(b.subarray(3, 35));
  expect(a.subarray(35)).not.toEqual(b.subarray(35));
  expect(Buffer.compare(a.subarray(35, 67), a.subarray(67))).toBeLessThan(0);
});
