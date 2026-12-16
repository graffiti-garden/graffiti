import { encode } from "@ipld/dag-cbor";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import type { ChannelAttestations as API } from "../../../index.js";
import { hmacFor } from "../../hmac.js";

function channelData(actor: string, channel: string) {
  return encode(["graffiti/channel-mask/v1", actor, channel]);
}

export class ChannelAttestations implements API {
  async attest(method: string, actor: string, channels: string[]) {
    const mac = hmacFor(method);
    const key = randomBytes(mac.size);
    const commitments = await Promise.all(
      [...new Set(channels)].map((channel) =>
        mac.digest(key, channelData(actor, channel)),
      ),
    );

    // Do not disclose the author's channel order in the stored record.
    commitments.sort((a, b) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
      return 0;
    });

    // One method prefix and one fresh key for the whole set, even when empty.
    const start = mac.prefix.length + key.length;
    const attestation = new Uint8Array(start + commitments.length * mac.size);
    attestation.set(mac.prefix);
    attestation.set(key, mac.prefix.length);
    for (const [i, tag] of commitments.entries()) {
      attestation.set(tag, start + i * mac.size);
    }
    return attestation;
  }

  async match(attestation: Uint8Array, actor: string, candidates: string[]) {
    const mac = hmacFor(attestation);
    const start = mac.prefix.length + mac.size;
    if (attestation.length < start || (attestation.length - start) % mac.size !== 0)
      throw new Error("Invalid channel attestation");

    const key = attestation.subarray(mac.prefix.length, start);
    const remaining = new Set<string>();
    for (let i = start; i < attestation.length; i += mac.size) {
      remaining.add(bytesToHex(attestation.subarray(i, i + mac.size)));
    }
    const names = [...new Set(candidates)];
    const tags = await Promise.all(
      names.map((channel) => mac.digest(key, channelData(actor, channel))),
    );
    // Each match accounts for one commitment, even with duplicate candidates.
    const channels = names.filter((_, i) => remaining.delete(bytesToHex(tags[i])));
    return { channels, complete: remaining.size === 0 };
  }
}
