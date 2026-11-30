import type { JSONSchema } from "@graffiti-garden/api";
import { decode, encode } from "@ipld/dag-cbor";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { array, boolean, custom, int, nullable, strictObject, string, tuple } from "zod/mini";
import { MessageBaseSchema, type InboxMessageBase, type Message } from "../4-inboxes";
import { fetchWithErrorHandling, readResponseBytes, verifyHTTPSEndpoint } from "../utilities";
import type { ExplicitEncryption, ChannelKeyDocs } from "./explicit";
import { factsFor, planFilter, unindexed, type ClearFilter, type EncryptedFilter, type Fact } from "./filters";

import type { InboxRoute } from "../inbox-routes";
const bytes = custom<Uint8Array>(value => value instanceof Uint8Array);
const Keys = strictObject({ keys: nullable(tuple([bytes, bytes])) });
const Page = strictObject({ results: array(strictObject({ id: string(), seq: int(), envelope: bytes })), after: int(), hasMore: boolean() });
const Id = strictObject({ id: string() });
const encoder = new TextEncoder();
export const sharedIdPrefix = "graffiti.shared.message.v1:";
const idPattern = /^[0-9a-f]{64}$/;

function serviceBase(endpoint: string) {
  verifyHTTPSEndpoint(endpoint);
  const url = new URL(endpoint);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid encrypted shared inbox endpoint");
  }
  return url.href.replace(/\/$/, "");
}

async function request(endpoint: string, op: string, data: object, token?: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  const response = await fetchWithErrorHandling(`${serviceBase(endpoint)}/qe/v1/${op}`, {
    method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/cbor", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: encode(data).slice(), signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (response.status === 204) return null;
  return decode(await readResponseBytes(response, 4 * 1024 * 1024));
}

// A routing scope is public to this inbox. It cannot be used as a wrapping key.
// Domain separation also keeps get(objectURL) distinct from replies on that URL.
async function capability(endpoint: string, lookup: InboxRoute) {
  const base = serviceBase(endpoint);
  const input = await crypto.subtle.importKey("raw", encoder.encode("channel" in lookup ? lookup.channel : lookup.url), "HKDF", false, ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: encoder.encode("graffiti/shared-inbox/qe/v1"),
    info: encode([base, "channel" in lookup ? "channel" : "url"]).slice() };
  const material = new Uint8Array(await crypto.subtle.deriveBits(params, input, 192 * 8));
  try {
    return {
      scope: bytesToHex(material.subarray(0, 32)), wrappingKey: material.slice(32, 128),
      content: await crypto.subtle.importKey("raw", material.subarray(128, 160), "AES-GCM", false, ["encrypt", "decrypt"]),
      identity: await crypto.subtle.importKey("raw", material.subarray(160), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    };
  } finally { material.fill(0); }
}

type KeyStore = (scope: string, keys?: ChannelKeyDocs) => Promise<unknown>;
const serviceKeys = (endpoint: string, signal?: AbortSignal): KeyStore => (scope, keys) =>
  request(endpoint, "keys", keys ? { scope, keys } : { scope }, undefined, signal);

async function loadKeys(read: KeyStore, scope: string, qe: ExplicitEncryption, create: boolean) {
  let { keys } = Keys.parse(await read(scope));
  if (!keys && create) {
    ({ keys } = Keys.parse(await read(scope, qe.createKeys())));
    if (!keys) throw new Error("Shared inbox failed to provision encrypted indexes");
  }
  if (keys) qe.useKeys(keys as ChannelKeyDocs);
  return !!keys;
}

// Hash before indexing to bound the size of constants (including long JSON strings).
// The hash itself is encrypted by libmongocrypt and stays off the wire.
const digest = (term: string) => bytesToHex(sha256(encoder.encode(term)));
const aad = (scope: string, id: string) => encode(["graffiti/shared-inbox/envelope/v1", scope, id]).slice();
const identify = async (key: CryptoKey, plaintext: Uint8Array<ArrayBuffer>) =>
  bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, plaintext)));

function encryptedRows(qe: ExplicitEncryption, facts: Fact[]) {
  const rows: {term: Uint8Array; n?: Uint8Array}[] = [];
  let size = 0;
  for (const fact of facts) {
    const row = { term: qe.term(digest(fact.term), false), ...(fact.n === undefined ? {} : { n: qe.number(fact.n) }) };
    size += row.term.length + (row.n?.length ?? 0) + 32;
    if (size > 7 * 1024 * 1024) return [{ term: qe.term(digest(unindexed), false) }];
    rows.push(row);
  }
  return rows;
}

function queryTokens(qe: ExplicitEncryption, filter: ClearFilter): EncryptedFilter {
  // Large/unsupported schemas remain correct via local validation of candidates.
  let count = 0;
  function fits(node: ClearFilter, depth: number): boolean {
    if (++count > 96 || depth > 8) return false;
    if (typeof node === "boolean" || "eq" in node || "range" in node) return true;
    if ("not" in node) return fits(node.not, depth + 1);
    return ("and" in node ? node.and : node.or).every(child => fits(child, depth + 1));
  }
  const eq = (term: string) => qe.term(digest(term), true);
  function encrypt(node: ClearFilter): EncryptedFilter {
    if (typeof node === "boolean") return node;
    if ("eq" in node) return { eq: eq(node.eq) };
    if ("range" in node) return { range: { term: eq(node.range.term), op: node.range.op, value: qe.bound(node.range.op, node.range.value) } };
    if ("not" in node) return { not: encrypt(node.not) };
    return "and" in node ? { and: node.and.map(encrypt) } : { or: node.or.map(encrypt) };
  }
  return fits(filter, 0) ? encrypt(filter) : true;
}

// URL projections support direct lookup and need only the envelope. Only a
// channel writer or filtered reader loads the searchable-encryption module.
async function openIndex(key: Awaited<ReturnType<typeof capability>>, needed: boolean) {
  try {
    if (!needed) return undefined;
    const { ExplicitEncryption } = await import("./explicit");
    return await ExplicitEncryption.open(key.wrappingKey);
  } finally {
    key.wrappingKey.fill(0);
  }
}

export async function sealSharedProjection(
  endpoint: string, lookup: InboxRoute, message: Message<{}>, keys: KeyStore = serviceKeys(endpoint),
) {
  const key = await capability(endpoint, lookup);
  const plaintext = encode(message).slice();
  const id = await identify(key.identity, plaintext);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(key.scope, id) }, key.content, plaintext,
  );
  const envelope = encode([1, iv, new Uint8Array(sealed)]);

  const qe = await openIndex(key, "channel" in lookup);
  try {
    let rows: ReturnType<typeof encryptedRows> = [];
    if (qe) {
      await loadKeys(keys, key.scope, qe, true);
      rows = encryptedRows(qe, factsFor(message.o));
    }
    return { scope: key.scope, id, envelope, rows };
  } finally {
    qe?.close();
  }
}

export async function sendSharedProjection(endpoint: string, lookup: InboxRoute, message: Message<{}>) {
  const sealed = await sealSharedProjection(endpoint, lookup, message);
  const ack = Id.parse(await request(endpoint, "send", sealed));
  if (ack.id !== sealed.id) throw new Error("Shared inbox acknowledged a different projection");
  return sharedIdPrefix + sealed.id;
}

export async function readSharedProjection(endpoint: string, lookup: InboxRoute, schema: JSONSchema, after: number, signal?: AbortSignal) {
  const key = await capability(endpoint, lookup);
  const clear = "channel" in lookup ? planFilter(schema) : true;
  const qe = await openIndex(key, typeof clear !== "boolean");
  try {
    const messages: InboxMessageBase[] = [];
    let filter: EncryptedFilter = typeof clear === "boolean" ? clear : true;
    if (qe) {
      if (!await loadKeys(serviceKeys(endpoint, signal), key.scope, qe, false)) return { messages, after, hasMore: false };
      filter = queryTokens(qe, clear);
    }
    const page = Page.parse(await request(endpoint, "query", { scope: key.scope, after, filter, limit: 50 }, undefined, signal));
    if (page.results.length > 50) throw new Error("Oversized encrypted inbox page");
    let last = after;
    for (const item of page.results) {
      if (item.seq <= last) throw new Error("Invalid encrypted inbox sequence");
      last = item.seq;
      // The inbox accepts submissions from anyone. A single malformed envelope
      // must not hide valid later messages in the same incremental stream.
      if (!idPattern.test(item.id) || item.envelope.length < 28) continue;
      try {
        const parts = decode<unknown>(item.envelope);
        if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== 1 || !(parts[1] instanceof Uint8Array) || parts[1].length !== 12 || !(parts[2] instanceof Uint8Array)) continue;
        const params = { name: "AES-GCM", iv: parts[1].slice(), additionalData: aad(key.scope, item.id) };
        const plaintext = new Uint8Array(await crypto.subtle.decrypt(params, key.content, parts[2].slice()));
        if (await identify(key.identity, plaintext) !== item.id) continue;
        messages.push({ id: sharedIdPrefix + item.id, m: MessageBaseSchema.parse(decode(plaintext)) });
      } catch {
        continue;
      }
    }
    if (page.after < last || (page.hasMore && page.after <= after)) throw new Error("Invalid shared inbox continuation");
    return { messages, after: page.after, hasMore: page.hasMore };
  } finally {
    qe?.close();
  }
}

export async function setSharedPins(endpoint: string, ids: string[], token: string, pin: boolean) {
  for (let i = 0; i < ids.length; i += 100) {
    await request(endpoint, pin ? "pin" : "unpin", { ids: ids.slice(i, i + 100).map(id => id.slice(sharedIdPrefix.length)) }, token);
  }
}
