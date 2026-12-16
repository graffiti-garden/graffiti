import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { channelAttestationsTests } from "../../../../tests/index.js";
import { ChannelAttestations } from "../index.js";

const method = "hmac:sha2-256";
channelAttestationsTests(() => new ChannelAttestations(), method);

const primitive = new ChannelAttestations();
const attestation = hexToBytes(
  "0112" +
    "07".repeat(32) +
    "9f484760f982af2b1c35180c61035040ce0b126946c88df40c673f23986a3bb3",
);

test("reads the HMAC-SHA256 prefix, salt and commitments from one byte string", async () => {
  expect(await primitive.match(attestation, "did:example:alice", ["home", "work"])).toEqual({
    channels: ["work"],
    complete: true,
  });
  const otherSalt = attestation.with(2, 8);
  expect(await primitive.match(otherSalt, "did:example:alice", ["work"])).toEqual({
    channels: [],
    complete: false,
  });
});

test("rejects a truncated salt, partial commitment, or unknown method", async () => {
  for (const invalid of [
    attestation.subarray(0, 33),
    attestation.subarray(0, -1),
    attestation.with(0, 0xff),
    attestation.with(1, 0xff),
  ]) {
    await expect(primitive.match(invalid, "alice", [])).rejects.toThrow();
  }
});

test("writes one method prefix, a fresh salt, and sorted commitments", async () => {
  const a = await primitive.attest(method, "alice", ["a", "b", "a"]);
  const b = await primitive.attest(method, "alice", ["a", "b"]);
  expect([...a.subarray(0, 2)]).toEqual([1, 0x12]);
  expect(a.length).toBe(2 + 32 + 2 * 32);
  expect(a.subarray(2, 34)).not.toEqual(b.subarray(2, 34));
  expect(a.subarray(34)).not.toEqual(b.subarray(34));
  expect(Buffer.compare(a.subarray(34, 66), a.subarray(66))).toBeLessThan(0);
});
