import { hmac } from "@noble/hashes/webcrypto.js";
import { multihash } from "./multihash.js";

// The first byte identifies HMAC in Graffiti. The multihash code that
// follows identifies the hash, which determines the width of each tag.
const HMAC_CODE = 0x01;

function createHMAC(hashMethod: string) {
  const { code, digest: hash } = multihash(hashMethod);
  return {
    method: `hmac:${hashMethod}`,
    prefix: Uint8Array.of(HMAC_CODE, ...code),
    size: hash.outputLen,
    digest(key: Uint8Array, message: Uint8Array) {
      return hmac(hash, key, message);
    },
  };
}

const methods = [createHMAC("sha2-256")];

/**
 * Writers choose a method by name. Readers recover it from the prefix
 * on the attestation or mask, independently of the writer's current choice.
 */
export function hmacFor(method: string | Uint8Array) {
  const selected = methods.find(({ method: name, prefix }) =>
    typeof method === "string"
      ? method === name
      : prefix.every((byte, i) => method[i] === byte),
  );
  if (!selected) throw new Error("Unrecognized HMAC method");
  return selected;
}
