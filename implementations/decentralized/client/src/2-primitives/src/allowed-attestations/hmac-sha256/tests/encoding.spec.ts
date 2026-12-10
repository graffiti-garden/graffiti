import { createHmac } from "node:crypto";
import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { AllowedAttestations, ALLOWED_ATTESTATION_METHOD_HMAC_SHA256 } from "../index.js";

const primitive = new AllowedAttestations();
const actor = "did:example:alice";
const prefix = Uint8Array.of(0, 0x12, 32);

test("validates a known HMAC-SHA256 ticket and rejects a changed attestation", async () => {
  const ticket = Uint8Array.of(...prefix, ...Array.from({ length: 32 }, (_, i) => i));
  const attestation = hexToBytes("d591a23b4a60b48d79d5b46fd3c7b3050809affdf9ce4a34a8e73bf4e98a215a");
  expect(await primitive.validate(attestation, actor, ticket)).toBe(true);
  attestation[0] ^= 1;
  expect(await primitive.validate(attestation, actor, ticket)).toBe(false);
});

test("writes the method on the ticket and the HMAC of the actor in the attestation", async () => {
  const { attestation, ticket } = await primitive.attest(ALLOWED_ATTESTATION_METHOD_HMAC_SHA256, actor);
  expect(ticket.subarray(0, prefix.length)).toEqual(prefix);
  const key = ticket.subarray(prefix.length);
  expect(attestation).toEqual(new Uint8Array(createHmac("sha256", key).update(actor).digest()));
});

test("rejects an unknown ticket method even when the key matches", async () => {
  const { attestation, ticket } = await primitive.attest(ALLOWED_ATTESTATION_METHOD_HMAC_SHA256, actor);
  ticket[0] = 0xff;
  await expect(primitive.validate(attestation, actor, ticket)).rejects.toThrow();
});
