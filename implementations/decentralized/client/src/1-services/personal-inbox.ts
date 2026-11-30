import { compileGraffitiObjectSchema, GraffitiErrorCursorExpired, GraffitiErrorTooLarge, type JSONSchema } from "@graffiti-garden/api";
import { decode, encode } from "@ipld/dag-cbor";
import { base64url, CompactEncrypt, compactDecrypt, decodeProtectedHeader, importJWK } from "jose";
import { MessageBaseSchema, type InboxMessageBase, type Message } from "./4-inboxes";
import { openPersonalCache, PersonalInboxAuth, sessionSecret } from "./personal-inbox-auth";
import { encryptedMessageShape, personalEndpoint, PERSONAL_TYPE } from "./personal-inbox-format";
import { GraffitiErrorUnauthorized } from "./utilities";

type Endpoint = NonNullable<ReturnType<typeof personalEndpoint>>;
export type PersonalFilter = { tags: Uint8Array[]; schema: JSONSchema };
type Page = { cursor: string; results: InboxMessageBase[]; hasMore: boolean; waitTil?: number };
type ReadPage = (endpoint: string, token: string, cursor?: string, signal?: AbortSignal) => Promise<Page>;
const CURSOR = "urn:graffiti:personal-inbox:cursor:v1";
const text = new TextEncoder();

function encodeMessage(message: Message<{}>) {
  const payload = encode({ m: MessageBaseSchema.parse(message) });
  if (new Set(message.t.map(tag => base64url.encode(tag))).size !== message.t.length) throw new Error("Message tags must be unique");
  if (payload.length > 32 * 1024) throw new GraffitiErrorTooLarge("Inbox message exceeds 32 KiB");
  return payload;
}

export function sealPersonalMessage(endpoint: Endpoint, message: Message<{}>) {
  return sealPayload(endpoint, encodeMessage(message));
}

async function sealPayload(endpoint: Endpoint, payload: Uint8Array): Promise<Message<{}>> {
  // The protected address prevents moving a sealed delivery to another service using the same key.
  const key = await importJWK(endpoint.key, "ECDH-ES");
  const ciphertext = await new CompactEncrypt(payload)
    .setProtectedHeader({ typ: PERSONAL_TYPE, alg: "ECDH-ES", enc: "A256GCM", aud: endpoint.url })
    .encrypt(key);
  return {
    t: [], o: { url: PERSONAL_TYPE, actor: PERSONAL_TYPE, channels: [], value: {} },
    m: text.encode(ciphertext),
  };
}

// Reads only the public envelope header. Message acceptance still requires authenticated decryption.
export function addressedTo(endpoint: Endpoint, message: Message<{}>) {
  if (!encryptedMessageShape(message)) return false;
  try {
    const header = decodeProtectedHeader(new TextDecoder().decode(message.m));
    return header.typ === PERSONAL_TYPE && header.aud === endpoint.url && header.alg === "ECDH-ES" && header.enc === "A256GCM";
  } catch { return false; }
}

async function openMessage(endpoint: Endpoint, sealed: Message<{}>, key: CryptoKey) {
  if (!encryptedMessageShape(sealed)) return;
  try {
    const { plaintext, protectedHeader } = await compactDecrypt(new TextDecoder().decode(sealed.m), key, {
      keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"],
    });
    if (protectedHeader.typ !== PERSONAL_TYPE || protectedHeader.aud !== endpoint.url) return;
    return MessageBaseSchema.parse(decode<{ m: unknown }>(plaintext).m);
  } catch { /* Anyone can send; malformed deliveries must not block later messages. */ }
}

function remember<T>(cache: Map<string, T>, id: string, item: T, limit: number) {
  if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(id, item);
}

export class PersonalInbox {
  private readonly outgoing = new Map<string, Promise<Message<{}>>>();
  private readonly pages = new Map<string, Page>();

  constructor(private readonly auth = new PersonalInboxAuth()) {}

  async seal(endpoint: Endpoint, message: Message<{}>) {
    const payload = encodeMessage(message);
    const hash = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encode([endpoint.url, payload]).slice())));
    let sealed = this.outgoing.get(hash);
    if (!sealed) {
      sealed = this.sealForRetry(endpoint, payload, hash).catch(error => { this.outgoing.delete(hash); throw error; });
      remember(this.outgoing, hash, sealed, 128);
    }
    return sealed;
  }

  private async sealForRetry(endpoint: Endpoint, payload: Uint8Array, hash: string) {
    // An interrupted send resubmits the same randomized JWE, including after a reload.
    const cache = await openPersonalCache("graffiti-personal-inbox-sends-v1");
    if (!cache) return sealPayload(endpoint, payload);
    const entry = "https://graffiti.invalid/personal-send/" + hash;
    const seal = async () => {
      const saved = await cache.match(entry).catch(() => undefined);
      if (saved) {
        try {
          const sealed = MessageBaseSchema.parse(decode(await saved.arrayBuffer()));
          if (addressedTo(endpoint, sealed)) return sealed;
        } catch { /* Replace damaged local ciphertext. */ }
      }
      const sealed = await sealPayload(endpoint, payload);
      await cache.put(entry, new Response(encode(sealed).slice())).catch(() => {});
      return sealed;
    };
    return globalThis.navigator?.locks ? navigator.locks.request(entry, seal) : seal();
  }

  async read(
    endpoint: Endpoint, mode: "query" | "export", request: PersonalFilter | { cursor?: string },
    token: string | null | undefined, readPage: ReadPage, signal?: AbortSignal,
  ): Promise<Page & { waitTil: number | undefined }> {
    if (!token) throw new GraffitiErrorUnauthorized("Personal inbox reads require owner authorization");
    const secret = await sessionSecret(CURSOR, endpoint.url, token);
    let filter = "tags" in request ? request : undefined;
    let next: string | undefined;
    if ("cursor" in request && request.cursor !== undefined) {
      try {
        const { plaintext, protectedHeader } = await compactDecrypt(request.cursor, secret, {
          keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
        });
        const cursor = decode<{ mode: string; next: string; filter?: PersonalFilter }>(plaintext);
        if (protectedHeader.typ !== CURSOR || cursor.mode !== mode || typeof cursor.next !== "string") throw Error();
        next = cursor.next;
        filter = cursor.filter;
      } catch {
        throw new GraffitiErrorCursorExpired("Invalid personal inbox cursor");
      }
    }
    const matches = filter && await compileGraffitiObjectSchema(filter.schema);
    const tags = filter && new Set(filter.tags.map(tag => base64url.encode(tag)));
    signal?.throwIfAborted();

    // Full, immutable pages can be reused for a different filter. The tail and owner
    // exports always go to the service. Stored pin hints never outlive their response.
    const pageId = base64url.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encode([secret, next ?? null]).slice())));
    let page = mode === "query" ? this.pages.get(pageId) : undefined;
    if (!page) {
      page = await readPage(endpoint.url, token, next, signal);
      if (page.hasMore) {
        remember(this.pages, pageId, { ...page, results: page.results.map(({ id, m }) => ({ id, m })) }, 8);
      }
    }
    const results: InboxMessageBase[] = [];
    if (page.results.length) {
      const key = await this.auth.ownerKey(endpoint.url, endpoint.id, token);
      for (const row of page.results) {
        signal?.throwIfAborted();
        const message = await openMessage(endpoint, row.m, key);
        if (message && (!tags || message.t.some(tag => tags.has(base64url.encode(tag)))) &&
          (!matches || matches(message.o))) results.push({ ...row, m: message });
      }
    }
    const cursor = await new CompactEncrypt(encode({ mode, next: page.cursor, ...(filter && { filter }) }))
      .setProtectedHeader({ typ: CURSOR, alg: "dir", enc: "A256GCM" }).encrypt(secret);
    return { ...page, results, cursor, waitTil: page.waitTil };
  }
}
