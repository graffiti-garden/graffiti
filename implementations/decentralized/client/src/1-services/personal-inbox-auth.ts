import { CompactEncrypt, compactDecrypt, exportJWK, generateKeyPair, importJWK, base64url, type JWK } from "jose";
import { personalInboxId } from "./personal-inbox-format";

const KEY_FILE = "graffiti-personal-inbox-key-v1";
const WRAP_TYPE = "urn:graffiti:personal-inbox:local-key:v1";
const text = new TextEncoder();

export async function generateInboxCredential() {
  const { privateKey } = await generateKeyPair("ECDH-ES", { crv: "P-256", extractable: true });
  const key = await exportJWK(privateKey);
  return { serviceId: personalInboxId(key), recovery: JSON.stringify({ format: KEY_FILE, key }) };
}

async function readRecovery(id: string, recovery: string) {
  const { format, key } = JSON.parse(recovery) as { format: string; key: JWK };
  if (format !== KEY_FILE || !key?.d || personalInboxId(key) !== id) {
    throw new Error("This recovery file does not match the personal inbox");
  }
  return await importJWK({ kty: "EC", crv: "P-256", x: key.x, y: key.y, d: key.d }, "ECDH-ES") as CryptoKey;
}

// The OAuth bearer is high entropy. Separate domains bind local cursors and
// cached credentials to one inbox and grant without sending either to the issuer.
export async function sessionSecret(purpose: string, endpoint: string, token: string) {
  const key = await crypto.subtle.importKey("raw", text.encode(token), "HKDF", false, ["deriveBits"]);
  const domain = { name: "HKDF", hash: "SHA-256", salt: text.encode(endpoint), info: text.encode(purpose) };
  return new Uint8Array(await crypto.subtle.deriveBits(domain, key, 256));
}

async function selectRecovery(): Promise<string> {
  if (typeof document === "undefined") {
    const path = typeof process !== "undefined" && process.env.GRAFFITI_PERSONAL_INBOX_KEY_FILE;
    if (!path) throw new Error("Set GRAFFITI_PERSONAL_INBOX_KEY_FILE to the owner's recovery file");
    const fs = await import("node:fs/promises").catch(() => { throw new Error("Cannot read the personal inbox recovery file"); });
    return fs.readFile(path, "utf8");
  }
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-label", "Unlock personal inbox");
  // The data guard normally hides its iframe. Only a visibility flag leaves it.
  const visible = (show: boolean) => {
    if (window.parent !== window) window.parent.postMessage({ type: "graffiti-guard:set-visible", visible: show }, "*");
  };
  const label = document.createElement("label");
  label.textContent = "Open your Graffiti personal inbox recovery file to read messages on this device. ";
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  label.append(input);
  const cancel = document.createElement("button");
  cancel.textContent = "Cancel";
  dialog.append(label, cancel);
  document.body.append(dialog);
  try {
    return await new Promise<string>((resolve, reject) => {
      dialog.oncancel = () => reject(new Error("Personal inbox unlock cancelled"));
      cancel.onclick = () => reject(new Error("Personal inbox unlock cancelled"));
      input.onchange = () => {
        if (input.files?.[0]) input.files[0].text().then(resolve, reject);
      };
      dialog.showModal();
      visible(true);
      input.focus();
    });
  } finally {
    dialog.remove();
    visible(false);
  }
}

export async function openPersonalCache(name: string) {
  try { return await globalThis.caches?.open(name); }
  catch { /* A partition may block persistent storage. */ }
}

export class PersonalInboxAuth {
  private readonly unlocked = new Map<string, Promise<CryptoKey>>();

  constructor(private readonly recover: () => Promise<string> = selectRecovery) {}

  async ownerKey(endpoint: string, id: string, token: string) {
    const secret = await sessionSecret(WRAP_TYPE, endpoint, token);
    const cacheId = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", secret)));
    let key = this.unlocked.get(cacheId);
    if (!key) {
      key = this.unlock(id, secret, cacheId).catch(error => {
        this.unlocked.delete(cacheId);
        throw error;
      });
      this.unlocked.set(cacheId, key);
    }
    return key;
  }

  private async unlock(id: string, secret: Uint8Array, cacheId: string) {
    const cache = await openPersonalCache("graffiti-personal-inbox-keys-v1");
    const entry = `https://graffiti.invalid/personal-key/${cacheId}`;
    const stored = await cache?.match(entry).catch(() => undefined);
    if (stored) {
      try {
        const { plaintext, protectedHeader } = await compactDecrypt(await stored.text(), secret, {
          keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
        });
        if (protectedHeader.typ === WRAP_TYPE) return await readRecovery(id, new TextDecoder().decode(plaintext));
      } catch { /* Ask for the portable file if this cached copy is corrupt. */ }
    }
    const recovery = await this.recover();
    const key = await readRecovery(id, recovery);
    if (cache) {
      const wrapped = await new CompactEncrypt(text.encode(recovery))
        .setProtectedHeader({ typ: WRAP_TYPE, alg: "dir", enc: "A256GCM" }).encrypt(secret);
      await cache.put(entry, new Response(wrapped)).catch(() => {});
    }
    return key;
  }
}
