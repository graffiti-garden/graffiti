import { readFile, mkdir, writeFile, link, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { encode, decode } from "@ipld/dag-cbor";
import { getPublicKeyAsync, verifyAsync } from "@noble/ed25519";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/webcrypto.js";
import { GraffitiErrorNotFound, maskGraffitiObject, type GraffitiObjectBase } from "@graffiti-garden/api";
import * as z from "zod/mini";
import { DecentralizedIdentifiers } from "../src/1-services/2-dids";
import { StorageBuckets } from "../src/1-services/3-storage-buckets";
import { Inboxes, Uint8ArraySchema, type Message } from "../src/1-services/4-inboxes";
import { inboxRoutes } from "../src/1-services/inbox-routes";
import { publicInboxTag } from "../src/1-services/plain-inbox-tags";
import { StringEncoder, STRING_ENCODER_METHOD_BASE64URL } from "../src/2-primitives/1-string-encoding";
import { ContentAddresses, CONTENT_ADDRESS_METHOD_SHA256 } from "../src/2-primitives/2-content-addresses";
import { isChannelMaskSalt } from "../src/2-primitives/3-channel-attestations";
import { AllowedAttestations } from "../src/2-primitives/4-allowed-attestations";
import {
  encodeObjectUrl, MAX_OBJECT_SIZE_BYTES, ObjectEncoding, RecordKindSchema, type RecordKind,
} from "../src/3-protocol/3-object-encoding";
import {
  DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX, DID_SERVICE_ID_GRAFFITI_SHARED_INBOX_PREFIX,
  DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET, DID_SERVICE_TYPE_GRAFFITI_INBOX, DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET,
} from "../src/3-protocol/1-sessions/sessions";

import { exportOldInbox, readOldRecord } from "./old-assertion-services";

const archivedDid = z.object({
  id: z.url(), service: z.array(z.object({ id: z.string(), type: z.string(), serviceEndpoint: z.unknown() })),
});
const configSchema = z.strictObject({
  actor: z.url(), tokens: z.record(z.string(), z.string()),
  sourceToken: z.string(), sourceDidDocument: z.optional(archivedDid),
});
const selfMetadata = z.strictObject({
  k: z.string(), r: z.optional(RecordKindSchema), s: z.optional(z.array(Uint8ArraySchema)),
});
const legacyRecord = z.strictObject({
  v: z.looseObject({}), r: z.optional(RecordKindSchema),
  n: z.custom<Uint8Array>(v => v instanceof Uint8Array && v.length === 32),
  c: z.array(z.custom<Uint8Array>(v => v instanceof Uint8Array && v.length === 64)),
  a: z.optional(z.array(z.custom<Uint8Array>(v => v instanceof Uint8Array && v.length === 32))),
});
const planSchema = z.strictObject({
  source: z.string(), url: z.string(), key: z.string(), bytes: Uint8ArraySchema,
  tickets: z.optional(z.array(Uint8ArraySchema)),
});
type Plan = z.infer<typeof planSchema>;
const strings = new StringEncoder();
const addresses = new ContentAddresses();
const allowed = new AllowedAttestations();
const format = new ObjectEncoding({ stringEncoder: strings, contentAddresses: addresses, allowedAttestations: allowed });
const utf8 = new TextEncoder();
const equalBytes = (left: Uint8Array, right: Uint8Array) => Buffer.from(left).equals(right);

async function verifySource(message: Message<{}>, bytes: Uint8Array, metadata: z.infer<typeof selfMetadata>) {
  const object = message.o;
  const address = await addresses.register(CONTENT_ADDRESS_METHOD_SHA256, bytes);
  const canonical = encodeObjectUrl(object.actor, await strings.encode(STRING_ENCODER_METHOD_BASE64URL, address));
  if (canonical !== object.url) throw new Error("source bytes do not match the author's URL");

  const record = decode<Record<string, unknown>>(bytes);
  if (isChannelMaskSalt(record.n)) return false; // Already written in the new format.
  const old = legacyRecord.parse(record);
  if (old.r !== metadata.r || !equalBytes(encode(old.v), encode(object.value))) {
    throw new Error("announcement value or kind differs from the stored record");
  }
  if (!equalBytes(message.t[0] ?? new Uint8Array(), utf8.encode(canonical)) ||
    old.c.length !== object.channels.length || message.t.length !== 1 + old.c.length ||
    new Set(object.channels).size !== old.c.length) throw new Error("complete original channel list required");
  for (const [i, channel] of object.channels.entries()) {
    const key = await getPublicKeyAsync(await sha256(utf8.encode(channel)));
    if (!equalBytes(message.t[i + 1], new Uint8Array([0, ...key])) ||
        !await verifyAsync(old.c[i], utf8.encode(object.actor), key)) {
      throw new Error("invalid original channel signature");
    }
  }
  if (old.a) {
    if (!object.allowed || !metadata.s || object.allowed.length !== old.a.length || metadata.s.length !== old.a.length) {
      throw new Error("complete original allowed list and tickets required");
    }
    for (const [i, actor] of object.allowed.entries()) {
      if (!await allowed.validate(old.a[i], actor, metadata.s[i])) throw new Error("invalid original recipient ticket");
    }
  } else if (Array.isArray(object.allowed) || metadata.s) {
    throw new Error("unexpected allowed list or tickets");
  }
  return true;
}

function errorCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code;
}

// Link a complete file into place exactly once, including when two invocations race.
// An interrupted publication must reuse the same random URL, bucket key and tickets.
async function loadPlan(path: string, object: GraffitiObjectBase, kind?: RecordKind): Promise<Plan> {
  try { return planSchema.parse(decode(await readFile(path))); }
  catch (error) { if (!errorCode(error, "ENOENT")) throw error; }
  const { object: next, objectBytes, allowedTickets } = await format.encode<{}>(object, object.actor, kind);
  const plan = {
    source: object.url, url: next.url, bytes: objectBytes,
    key: await strings.encode(STRING_ENCODER_METHOD_BASE64URL, randomBytes(32)),
    ...(allowedTickets && { tickets: allowedTickets }),
  };
  const temporary = path + "." + crypto.randomUUID();
  await writeFile(temporary, encode(plan), { flag: "wx", mode: 0o600, flush: true });
  try {
    await link(temporary, path);
    return plan;
  } catch (error) {
    if (!errorCode(error, "EEXIST")) throw error;
    return planSchema.parse(decode(await readFile(path)));
  } finally { await unlink(temporary); }
}

export async function migrateAssertions(configuration: unknown, journal: string, report = console.log) {
  const { actor, tokens, sourceToken, sourceDidDocument } = configSchema.parse(configuration);
  const dids = new DecentralizedIdentifiers();
  const inboxes = new Inboxes();
  const buckets = new StorageBuckets();
  const myDoc = await dids.resolve(actor);
  if (myDoc.id !== actor) throw new Error("DID document does not belong to the configured actor");

  function endpoint(document: typeof myDoc | z.infer<typeof archivedDid>, id: string, type: string) {
    const value = document.service?.find(service => service.id === id && service.type === type)?.serviceEndpoint;
    if (typeof value !== "string" || new URL(value).protocol !== "https:") throw new Error("Missing HTTPS service " + id);
    return value;
  }
  function personalDestination(document: typeof myDoc) {
    const url = endpoint(document, DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX, DID_SERVICE_TYPE_GRAFFITI_INBOX);
    // The installed provider can require a particular personal-endpoint format.
    // Only the historical reader deliberately uses the frozen source dialect.
    const provider: Inboxes & { personalEndpoint?(url: string): string } = inboxes;
    return provider.personalEndpoint ? provider.personalEndpoint(url) : url;
  }
  function token(url: string) {
    if (!Object.hasOwn(tokens, url) || !tokens[url]) throw new Error("Missing credential for configured service " + url);
    return tokens[url];
  }
  const oldDoc = sourceDidDocument ?? myDoc;
  if (oldDoc.id !== actor) throw new Error("Historical DID document belongs to a different actor");
  const oldPersonal = endpoint(oldDoc, DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX, DID_SERVICE_TYPE_GRAFFITI_INBOX);
  const oldBucket = endpoint(oldDoc, DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET, DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET);
  const personal = personalDestination(myDoc);
  const bucket = endpoint(myDoc, DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET, DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET);
  const shared = (myDoc.service ?? [])
    .filter(s => s.type === DID_SERVICE_TYPE_GRAFFITI_INBOX && s.id.startsWith(DID_SERVICE_ID_GRAFFITI_SHARED_INBOX_PREFIX) &&
      /^\d+$/.test(s.id.slice(DID_SERVICE_ID_GRAFFITI_SHARED_INBOX_PREFIX.length)))
    .map(s => endpoint(myDoc, s.id, s.type as string));
  if (!shared.length) throw new Error("No shared inbox advertised by the actor");
  [personal, bucket, ...shared].forEach(token);
  await mkdir(journal, { mode: 0o700, recursive: true });

  async function publish(object: GraffitiObjectBase, plan: Plan, kind?: RecordKind) {
    const routes = inboxRoutes(object);
    const meta = { k: plan.key, ...(kind === undefined ? {} : { r: kind }) };
    const tagsFor = (recipient: string) => Promise.all(routes.map(route => publicInboxTag(route, recipient)));
    await buckets.put(bucket, plan.key, plan.bytes, token(bucket));
    if (object.allowed) {
      for (const [i, recipient] of object.allowed.entries()) {
        if (recipient === actor) continue;
        const target = await dids.resolve(recipient);
        if (target.id !== recipient) throw new Error("Recipient DID mismatch");
        await inboxes.send(personalDestination(target), {
          o: maskGraffitiObject(object, [], recipient), t: await tagsFor(recipient), m: encode({ ...meta, a: plan.tickets![i] }),
        });
      }
    } else {
      for (const url of shared) {
        const ids = [];
        for (const route of routes) ids.push(await inboxes.send(url, {
          o: maskGraffitiObject(object, []), t: [], m: encode(meta),
        }, route));
        await inboxes.pin(url, ids, token(url));
      }
    }
    const id = await inboxes.send(personal, {
      o: object, t: await tagsFor(actor), m: encode({ ...meta, ...(plan.tickets && { s: plan.tickets }) }),
    });
    await inboxes.pin(personal, [id], token(personal));
  }

  let cursor: string | undefined;
  let errors = 0;
  do {
    const page = await exportOldInbox(oldPersonal, sourceToken, cursor);
    for (const { m } of page.results) {
      if (m.o.actor !== actor) continue;
      try {
        const metadata = decode(m.m);
        if (metadata && typeof metadata === "object" && "d" in metadata && metadata.d === true) continue;
        const source = selfMetadata.parse(metadata);
        let bytes: Uint8Array;
        try { bytes = await readOldRecord(oldBucket, source.k, MAX_OBJECT_SIZE_BYTES); }
        catch (error) {
          if (!(error instanceof GraffitiErrorNotFound)) throw error;
          report(JSON.stringify({ unavailable: m.o.url }));
          continue; // Includes previously deleted records.
        }
        if (!await verifySource(m, bytes, source)) continue;
        const filename = join(journal, bytesToHex(await sha256(utf8.encode(m.o.url))));
        const plan = await loadPlan(filename, m.o, source.r);
        if (plan.source !== m.o.url) throw new Error("Journal source URL mismatch");
        const object = { ...m.o, url: plan.url };
        await format.validate(object, plan.bytes, plan.tickets && { allowedTickets: plan.tickets }, source.r);
        let complete = false;
        try { complete = (await readFile(filename + ".done", "utf8")) === plan.url; }
        catch (error) { if (!errorCode(error, "ENOENT")) throw error; }
        if (!complete) {
          await publish(object, plan, source.r);
          await writeFile(filename + ".done", plan.url, { mode: 0o600, flush: true });
        }
        report(JSON.stringify({ oldUrl: m.o.url, newUrl: plan.url }));
      } catch (error) {
        errors++;
        report(JSON.stringify({ failed: m.o.url, reason: error instanceof Error ? error.message : "unknown error" }));
      }
    }
    if (page.hasMore && page.cursor === cursor) throw new Error("Personal inbox export cursor did not advance");
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor !== undefined);
  if (errors) throw new Error(errors + " source announcement(s) could not be migrated; see the report");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , config, journal] = process.argv;
  if (config === "--help" || !config || !journal) {
    console.log("Usage: npm run migrate:assertions -- <private-config.json> <journal-directory>");
    process.exitCode = config === "--help" ? 0 : 2;
  } else {
    await migrateAssertions(JSON.parse(await readFile(config, "utf8")), journal);
  }
}
