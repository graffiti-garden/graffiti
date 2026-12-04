import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base64url, CompactEncrypt, compactDecrypt } from "jose";
import { encode } from "@ipld/dag-cbor";
import { ownerPublicKey } from "./owner-authorization";

export const BUCKET_OVERHEAD = 1 + 12 + 16; // version, GCM nonce and tag
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const wrapType = "graffiti-bucket-key-v1";

export function bucketEndpoint(endpoint: string) {
  const url = new URL(endpoint);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected an HTTPS storage bucket endpoint");
  }
  return url.href.replace(/\/+$/, "");
}

export function bucketItem(endpoint: string, key: string) {
  if (!key || key.length > 255 || !key.isWellFormed()) throw new Error("Invalid bucket key");
  // Derive the locator synchronously so concurrent reads enter the existing
  // zero-delay batch queue in the same turn, before any WebCrypto operation.
  const context = encode(["graffiti-bucket-v1", bucketEndpoint(endpoint)]);
  const bytes = hkdf(sha256, encoder.encode(key), undefined, context, 64);
  const locator = "b1." + base64url.encode(bytes.subarray(0, 32));
  let aesKey: Promise<CryptoKey> | undefined;
  return {
    locator,
    contentKey() {
      return aesKey ??= crypto.subtle.importKey("raw", bytes.slice(32), "AES-GCM", false, ["encrypt", "decrypt"])
        .finally(() => bytes.fill(0));
    },
  };
}

type Item = ReturnType<typeof bucketItem>;

export async function sealBucketValue(item: Item, value: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(item.locator) }, await item.contentKey(), value.slice(),
  );
  const wire = new Uint8Array(13 + encrypted.byteLength);
  wire[0] = 1;
  wire.set(iv, 1);
  wire.set(new Uint8Array(encrypted), 13);
  return wire;
}

export async function openBucketValue(item: Item, wire: Uint8Array) {
  if (wire[0] !== 1 || wire.length < BUCKET_OVERHEAD) throw new Error("Invalid encrypted bucket value");
  return new Uint8Array(await crypto.subtle.decrypt({
    name: "AES-GCM", iv: wire.slice(1, 13), additionalData: encoder.encode(item.locator),
  }, await item.contentKey(), wire.slice(13)));
}

export async function wrapItemKey(key: string, locator: string, publicBytes: Uint8Array<ArrayBuffer>) {
  return new CompactEncrypt(encoder.encode(key))
    .setProtectedHeader({ typ: wrapType, alg: "ECDH-ES", enc: "A256GCM", kid: locator })
    .encrypt(await ownerPublicKey(publicBytes));
}

export async function unwrapItemKey(endpoint: string, locator: string, wrapped: string, privateKey: CryptoKey) {
  const { plaintext, protectedHeader } = await compactDecrypt(wrapped, privateKey, {
    keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"],
  });
  const key = decoder.decode(plaintext);
  if (protectedHeader.typ !== wrapType || protectedHeader.kid !== locator || bucketItem(endpoint, key).locator !== locator) {
    throw new Error("Exported key does not match its bucket locator");
  }
  return key;
}
