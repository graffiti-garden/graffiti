import { encode } from "@ipld/dag-cbor";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { hmac, sha256 } from "@noble/hashes/webcrypto.js";
import type { ChannelAttestations as API } from "../../../index.js";
import { MULTIHASH_CODE_SHA256, MULTIHASH_LENGTH_SHA256 } from "../../content-addresses/sha256/index.js";

export const CHANNEL_ATTESTATION_METHOD_HMAC_SHA256 = "hmac:sha2-256";
// Graffiti's HMAC mask code, followed by the multihash code and digest length.
const HMAC_MASK_CODE = 1;
const prefix = Uint8Array.of(HMAC_MASK_CODE, MULTIHASH_CODE_SHA256, MULTIHASH_LENGTH_SHA256);
const saltEnd = prefix.length + MULTIHASH_LENGTH_SHA256;

function commitment(key: Uint8Array, actor: string, channel: string) {
  return hmac(sha256, key, encode(["graffiti/channel-mask/v1", actor, channel]));
}

export class ChannelAttestations implements API {
  async attest(method: string, actor: string, channels: string[]): Promise<Uint8Array> {
    if (method !== CHANNEL_ATTESTATION_METHOD_HMAC_SHA256) {
      throw new Error(`Unsupported channel attestation method: ${method}`);
    }
    const key = randomBytes(MULTIHASH_LENGTH_SHA256);
    const commitments = await Promise.all([...new Set(channels)].map(channel => commitment(key, actor, channel)));
    // Do not disclose the author's channel order in the stored record.
    commitments.sort((a, b) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    });
    // Prefix, one salt, then one fixed-width digest per distinct channel.
    const mask = new Uint8Array(saltEnd + commitments.length * MULTIHASH_LENGTH_SHA256);
    mask.set(prefix);
    mask.set(key, prefix.length);
    commitments.forEach((digest, i) => mask.set(digest, saltEnd + i * MULTIHASH_LENGTH_SHA256));
    return mask;
  }

  async match(mask: Uint8Array, actor: string, candidates: string[]): Promise<string[]> {
    const count = (mask.length - saltEnd) / MULTIHASH_LENGTH_SHA256;
    if (count < 0 || !Number.isInteger(count) || !prefix.every((byte, i) => mask[i] === byte)) {
      throw new Error("Invalid channel mask");
    }

    const key = mask.slice(prefix.length, saltEnd);
    const known = new Set<string>();
    for (let i = saltEnd; i < mask.length; i += MULTIHASH_LENGTH_SHA256) {
      known.add(bytesToHex(mask.subarray(i, i + MULTIHASH_LENGTH_SHA256)));
    }
    const found = await Promise.all(candidates.map(async channel => known.has(bytesToHex(await commitment(key, actor, channel)))));
    return candidates.filter((_, i) => found[i]);
  }
}
