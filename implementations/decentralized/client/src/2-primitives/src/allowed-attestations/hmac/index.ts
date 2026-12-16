import { concatBytes, randomBytes } from "@noble/hashes/utils.js";
import type { AllowedAttestations as API } from "../../../index.js";
import { hmacFor } from "../../hmac.js";

const encoder = new TextEncoder();

export class AllowedAttestations implements API {
  async attest(method: string, actor: string) {
    const mac = hmacFor(method);
    const ticket = randomBytes(mac.size);
    const tag = await mac.digest(ticket, encoder.encode(actor));

    // The stored attestation commits to the method. The recipient only needs the key.
    return { attestation: concatBytes(mac.prefix, tag), ticket };
  }

  async validate(attestation: Uint8Array, actor: string, ticket: Uint8Array) {
    const mac = hmacFor(attestation);
    const tag = attestation.subarray(mac.prefix.length);
    if (tag.length !== mac.size) throw new Error("Invalid allowed attestation length");
    if (ticket.length !== mac.size) return false;

    const expected = await mac.digest(ticket, encoder.encode(actor));
    return expected.every((byte, i) => tag[i] === byte);
  }
}
