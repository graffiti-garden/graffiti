import { sha256 } from "@noble/hashes/webcrypto.js";

// Multihash codes are unsigned varints. SHA2-256 fits in one byte.
// https://multiformats.io/multihash/
const sha2_256 = {
  name: "sha2-256",
  code: Uint8Array.of(0x12),
  digest: sha256,
};

export function multihash(method: string) {
  if (method !== sha2_256.name)
    throw new Error(`Unsupported multihash method: ${method}`);
  return sha2_256;
}
