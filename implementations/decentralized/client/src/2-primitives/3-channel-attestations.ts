import { encode as dagCborEncode } from "@ipld/dag-cbor";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { hmac, sha256 } from "@noble/hashes/webcrypto.js";
import { MULTIHASH_CODE_SHA256, MULTIHASH_LENGTH_SHA256 } from "./2-content-addresses";

// The method prefix is local to Graffiti just like the allowed-list ticket.
// One prefix and one random salt cover every channel on the object.
const METHOD_HMAC = 1;
const HEADER = [METHOD_HMAC, MULTIHASH_CODE_SHA256, MULTIHASH_LENGTH_SHA256];

export interface ChannelMask {
  salt: Uint8Array;
  commitments: Uint8Array[];
}

export function isChannelMaskSalt(bytes: unknown): bytes is Uint8Array {
  return bytes instanceof Uint8Array && bytes.length === HEADER.length + MULTIHASH_LENGTH_SHA256 &&
    HEADER.every((byte, index) => bytes[index] === byte);
}

function commitment(salt: Uint8Array, actor: string, channel: string) {
  return hmac(sha256, salt.subarray(HEADER.length), dagCborEncode(["graffiti/channel-mask/v1", actor, channel]));
}

export async function maskChannels(actor: string, channels: string[]): Promise<ChannelMask> {
  const salt = new Uint8Array([...HEADER, ...randomBytes(MULTIHASH_LENGTH_SHA256)]);
  const commitments = await Promise.all(channels.map(channel => commitment(salt, actor, channel)));
  return { salt, commitments };
}

export async function matchChannels(mask: ChannelMask, actor: string, candidates: string[]): Promise<string[]> {
  if (!isChannelMaskSalt(mask.salt)) throw new Error("Unsupported channel attestation format");
  const known = new Set(mask.commitments.map(bytes => bytesToHex(bytes)));
  const matches = await Promise.all(candidates.map(async channel => known.has(bytesToHex(await commitment(mask.salt, actor, channel)))));
  return candidates.filter((_, i) => matches[i]);
}
