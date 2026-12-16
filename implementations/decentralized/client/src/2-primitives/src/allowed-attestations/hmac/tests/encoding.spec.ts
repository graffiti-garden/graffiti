import { createHmac } from "node:crypto";
import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { allowedAttestationsTests } from "../../../../tests/index.js";
import { AllowedAttestations } from "../index.js";

const method = "hmac:sha2-256";
allowedAttestationsTests(() => new AllowedAttestations(), method);

const primitive = new AllowedAttestations();
const actor = "did:example:alice";

test("validates a known HMAC-SHA256 attestation and rejects a changed tag", async () => {
  const ticket = Uint8Array.from({ length: 32 }, (_, i) => i);
  const attestation = hexToBytes(
    "0112d591a23b4a60b48d79d5b46fd3c7b3050809affdf9ce4a34a8e73bf4e98a215a",
  );
  expect(await primitive.validate(attestation, actor, ticket)).toBe(true);
  attestation[2] ^= 1;
  expect(await primitive.validate(attestation, actor, ticket)).toBe(false);
});

test("stores the method and tag together and gives the recipient just the key", async () => {
  const { attestation, ticket } = await primitive.attest(method, actor);
  expect(ticket.length).toBe(32);
  const tag = createHmac("sha256", ticket).update(actor).digest();
  expect(attestation).toEqual(Uint8Array.of(1, 0x12, ...tag));

  // HMAC pads short keys with zeros. A ticket must still have the exact issued length.
  const extended = Uint8Array.of(...ticket, 0);
  expect(await primitive.validate(attestation, actor, extended)).toBe(false);
});

test("rejects an unknown method or a truncated attestation", async () => {
  const { attestation, ticket } = await primitive.attest(method, actor);
  for (const invalid of [
    attestation.with(0, 0xff),
    attestation.with(1, 0xff),
    attestation.subarray(0, -1),
  ]) {
    await expect(primitive.validate(invalid, actor, ticket)).rejects.toThrow();
  }
});
