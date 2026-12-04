// A DID advertises this opaque service ID as the last segment of its HTTPS URL.
export const PERSONAL_PREFIX = "graffiti-personal-";
export const PERSONAL_TYPE = "urn:graffiti:personal-inbox:jwe:v1";
// A canonical unpadded base64url encoding of exactly 32 bytes.
const coordinate = "[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]";
const identity = new RegExp(`^graffiti-personal-v1\\.(${coordinate})\\.(${coordinate})$`);

export function personalInboxKey(id: string) {
  if (!id.startsWith(PERSONAL_PREFIX)) return;
  const match = identity.exec(id);
  if (!match) throw new Error("Unsupported personal inbox identifier");
  return { kty: "EC", crv: "P-256", x: match[1], y: match[2] };
}

export function personalInboxId(key: { kty?: string; crv?: string; x?: string; y?: string }) {
  if (key.kty !== "EC" || key.crv !== "P-256") throw new Error("Expected a P-256 inbox key");
  const id = `graffiti-personal-v1.${key.x}.${key.y}`;
  personalInboxKey(id);
  return id;
}

export function personalEndpoint(endpoint: string) {
  const url = new URL(endpoint);
  const segments = url.pathname.split("/").map(decodeURIComponent);
  const id = segments.find(segment => segment.startsWith(PERSONAL_PREFIX));
  if (!id) return;
  if (!url.pathname.endsWith("/" + id) || segments.at(-1) !== id) throw new Error("Invalid personal inbox path");
  const key = personalInboxKey(id)!;
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid personal inbox endpoint");
  }
  return { url: url.href, id, key };
}

export function encryptedMessageShape(message: {
  t: unknown[]; o: { actor: string; url: string; channels: string[]; allowed?: unknown; value: object };
}) {
  return message.t.length === 0 && message.o.actor === PERSONAL_TYPE && message.o.url === PERSONAL_TYPE &&
    message.o.channels.length === 0 && message.o.allowed === undefined && Object.keys(message.o.value).length === 0;
}
