import { base64url } from "jose";
import { OWNER_AUTHORIZATION_PREFIX, ownerAuthorization } from "./utilities";
import { encode } from "@ipld/dag-cbor";

const curve = { name: "ECDH", namedCurve: "P-256" };
const memory = new Map<string, string>();
let cacheUnavailable = false;
const utf8 = new TextEncoder();
const cacheName = "graffiti-owner-authorization-v1";
const codePrefix = "gr1.";

async function record(id: string, value?: string): Promise<string | undefined> {
  if (!cacheUnavailable && (typeof window !== "undefined" || typeof caches !== "undefined")) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(id)));
    const key = "https://graffiti.invalid/owner/" + base64url.encode(digest);
    try {
      const cache = await globalThis.caches.open(cacheName);
      if (value === undefined) {
        const stored = await cache.match(key);
        value = stored && await stored.text();
        if (value === undefined) memory.delete(id);
      } else {
        await cache.put(key, new Response(value));
      }
    } catch {
      // A browser may deny any cache operation in an embedded document.
      // Its already-unlocked credentials stay usable until this page unloads.
      cacheUnavailable = true;
    }
  }
  if (value !== undefined) memory.set(id, value);
  return memory.get(id);
}

export async function createRecoveryCode(): Promise<string> {
  const { privateKey } = await crypto.subtle.generateKey(curve, true, ["deriveBits"]);
  return codePrefix + base64url.encode(new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey)));
}

async function keys(code: string) {
  if (!code.startsWith(codePrefix) || code.length > 400) throw new Error("Invalid account recovery code");
  const privateKey = await crypto.subtle.importKey("pkcs8", base64url.decode(code.slice(codePrefix.length)).slice(), curve, true, ["deriveBits"]);
  const { x, y } = await crypto.subtle.exportKey("jwk", privateKey);
  const publicKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x, y }, curve, true, []);
  const publicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  return { privateKey, publicBytes };
}

/** A serializable session may contain the bearer and public point. The private code stays local. */
export async function authorizeWithRecoveryCode(bearer: string, code: string): Promise<string> {
  const { publicBytes } = await keys(code);
  await record(base64url.encode(publicBytes), code);
  return OWNER_AUTHORIZATION_PREFIX + base64url.encode(encode([bearer, publicBytes]));
}

export function ownerPublicKey(bytes: Uint8Array<ArrayBuffer>) {
  return crypto.subtle.importKey("raw", bytes, curve, false, []);
}

async function ask(create: boolean): Promise<string> {
  if (typeof window === "undefined") {
    const code = typeof process !== "undefined" && process.env.GRAFFITI_RECOVERY_CODE;
    if (code) return code.trim();
    throw new Error("Set GRAFFITI_RECOVERY_CODE to the owner's account recovery code");
  }
  return (await import("./owner-recovery-dialog")).askRecoveryCode(create);
}

export const ownerCredentials = {
  async grant(bearer: string, account: string) {
    const open = async () => {
      const alias = "account:" + account;
      const publicId = await record(alias);
      const retry = publicId && await record("retry:" + publicId);
      const code = (!retry && publicId && await record(publicId)) || await ask(!publicId);
      const auth = await authorizeWithRecoveryCode(bearer, code);
      const id = base64url.encode(ownerAuthorization(auth).publicBytes);
      if (!retry && publicId && publicId !== id) throw new Error("Recovery code does not match this account");
      await record(alias, id);
      if (retry) await record("retry:" + publicId, "");
      return auth;
    };
    let entered = false;
    try {
      const locks = globalThis.navigator?.locks;
      if (!locks) return open();
      return await locks.request("graffiti-owner:" + account, () => {
        entered = true;
        return open();
      });
    } catch (error) {
      // A storage-blocked iframe may also deny access to Web Locks.
      if (entered || !(error instanceof DOMException && error.name === "SecurityError")) throw error;
      return open();
    }
  },

  async requestRecoveryOnNextLogin(auth: string) {
    const id = base64url.encode(ownerAuthorization(auth).publicBytes);
    await record("retry:" + id, "1");
  },

  async privateKey(auth: string) {
    const id = base64url.encode(ownerAuthorization(auth).publicBytes);
    const saved = await record(id);
    const code = saved ?? await ask(false);
    const { privateKey, publicBytes } = await keys(code);
    if (base64url.encode(publicBytes) !== id) throw new Error("Recovery code does not match this authorization");
    if (!saved) await record(id, code);
    return privateKey;
  },
};
