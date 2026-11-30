import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { encode, decode } from "@ipld/dag-cbor";
import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { randomBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/webcrypto.js";
import { migrateAssertions } from "../scripts/migrate-assertions.mjs";
import { StorageBuckets } from "../src/1-services/3-storage-buckets";
import { Inboxes, type Message } from "../src/1-services/4-inboxes";
import { publicInboxTag } from "../src/1-services/plain-inbox-tags";
import { StringEncoder, STRING_ENCODER_METHOD_BASE64URL } from "../src/2-primitives/1-string-encoding";
import { ContentAddresses, CONTENT_ADDRESS_METHOD_SHA256 } from "../src/2-primitives/2-content-addresses";
import { AllowedAttestations, ALLOWED_ATTESTATION_METHOD_HMAC_SHA256 } from "../src/2-primitives/4-allowed-attestations";
import { encodeObjectUrl, ObjectEncoding } from "../src/3-protocol/3-object-encoding";
import { GraffitiDecentralized } from "../src/3-protocol/5-graffiti";
import type { Sessions } from "../src/3-protocol/1-sessions/sessions";
import { readOldRecord } from "../scripts/old-assertion-services";
import { decentralizedTestUsers } from "./environment";

const [owner, reader] = decentralizedTestUsers;
const inboxes = new Inboxes();
const buckets = new StorageBuckets();
const strings = new StringEncoder();
const contentAddresses = new ContentAddresses();
const allowedAttestations = new AllowedAttestations();
const formatter = new ObjectEncoding({ stringEncoder: strings, contentAddresses, allowedAttestations });
const archive = "https://historical-provider.example";
const oldPersonal = archive + "/i/author";
const oldBucket = archive + "/s/author";
const oldToken = crypto.randomUUID();
const oldRecords = new Map<string, Uint8Array>();
const oldMessages: Message<{}>[] = [];

async function oldPost(allowed?: string[], corrupt?: "signature" | "ticket" | "names") {
  const channels = ["migration-known", "migration-secret"];
  const value = { text: "historical object", optional: null };
  const utf8 = new TextEncoder();
  const keys = await Promise.all(channels.map(c => sha256(utf8.encode(c))));
  const signatures = await Promise.all(keys.map(k => signAsync(utf8.encode(owner.actor), k)));
  if (corrupt === "signature") signatures[0][0] ^= 1;
  const tickets = allowed && await Promise.all(allowed.map(a => allowedAttestations.attest(ALLOWED_ATTESTATION_METHOD_HMAC_SHA256, a)));
  const bytes = encode({ v: value, c: signatures, n: randomBytes(32), r: 0, ...(tickets && { a: tickets.map(t => t.attestation) }) });
  const hash = await contentAddresses.register(CONTENT_ADDRESS_METHOD_SHA256, bytes);
  const url = encodeObjectUrl(owner.actor, await strings.encode(STRING_ENCODER_METHOD_BASE64URL, hash));
  const key = await strings.encode(STRING_ENCODER_METHOD_BASE64URL, randomBytes(32));
  const tags = await Promise.all(keys.map(async k => new Uint8Array([0, ...await getPublicKeyAsync(k)])));
  oldRecords.set(key, bytes);
  if (corrupt === "ticket") tickets![0].ticket[3] ^= 1;
  oldMessages.push({
    o: { actor: owner.actor, url, channels: corrupt === "names" ? [] : channels, value, ...(allowed && { allowed }) },
    t: [utf8.encode(url), ...tags], m: encode({ k: key, r: 0, ...(tickets && { s: tickets.map(t => t.ticket) }) }),
  });
  return { url, key, bytes, value, channels };
}

export function assertionMigrationTests(getSessions: () => ReturnType<Sessions["resolveSession"]>[]) {
  describe("Assertion migration", () => {
    let journal: string;
    let liveFetch: typeof fetch;
    beforeAll(async () => {
      journal = await mkdtemp(join(tmpdir(), "graffiti-assertions-"));
      liveFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : input;
        if (new URL(url).origin !== archive) return liveFetch(input, init);
        const request = new Request(input, init);
        if (request.method === "POST" && request.url === oldPersonal + "/export") {
          if (request.headers.get("Authorization") !== "Bearer " + oldToken) return new Response(null, { status: 401 });
          const page = { cursor: "end", hasMore: false, results: oldMessages.map((m, id) => ({ id: String(id), m })) };
          return new Response(encode(page).slice(), { headers: { "Content-Type": "application/cbor" } });
        }
        if (request.method === "GET" && request.url.startsWith(oldBucket + "/value/")) {
          const bytes = oldRecords.get(decodeURIComponent(request.url.slice((oldBucket + "/value/").length)));
          if (bytes) return new Response(bytes.slice());
        }
        return new Response(null, { status: 404 });
      };
    });
    afterAll(async () => {
      globalThis.fetch = liveFetch;
      await rm(journal, { recursive: true, force: true });
    });

    test("reissues verified records, resumes a partial publication and rejects invalid signatures", async () => {
      const [writer, recipient] = getSessions();
      const destinations = [writer.storageBucket, writer.personalInbox, ...writer.sharedInboxes];
      const config = {
        actor: writer.actor,
        sourceToken: oldToken,
        sourceDidDocument: { id: writer.actor, service: [
          { id: "#graffitiPersonalInbox", type: "GraffitiInbox", serviceEndpoint: oldPersonal },
          { id: "#graffitiStorageBucket", type: "GraffitiStorageBucket", serviceEndpoint: oldBucket },
        ] },
        tokens: Object.fromEntries(destinations.map(service => [service.serviceEndpoint, service.token])),
      };
      // Exercise the installed provider's hook, including providers which reject
      // a declared personal inbox before any announcement can be disclosed.
      const original = Object.getOwnPropertyDescriptor(Inboxes.prototype, "personalEndpoint");
      const checkRole = vi.fn(function (this: Inboxes, url: string): string {
        return original ? original.value.call(this, url) : url;
      });
      Object.defineProperty(Inboxes.prototype, "personalEndpoint", { configurable: true, value: checkRole });
      onTestFinished(() => {
        if (original) Object.defineProperty(Inboxes.prototype, "personalEndpoint", original);
        else Reflect.deleteProperty(Inboxes.prototype, "personalEndpoint");
      });
      const rejected = new Error("Unsupported personal endpoint");
      checkRole.mockImplementationOnce(() => { throw rejected; });
      await expect(migrateAssertions(config, journal)).rejects.toBe(rejected);
      const publicSource = await oldPost();
      const privateSource = await oldPost([reader.actor, owner.actor]);
      const lines: string[] = [];
      const pin = vi.spyOn(Inboxes.prototype, "pin").mockRejectedValueOnce(new Error("temporary pin failure"));
      try {
        await expect(migrateAssertions(config, journal, line => lines.push(line))).rejects.toThrow("could not be migrated");
      } finally { pin.mockRestore(); }
      await migrateAssertions(config, journal, line => lines.push(line)).catch(error => {
        throw new Error(lines.join("\n"), { cause: error });
      });

      expect(checkRole).toHaveBeenCalledWith(writer.personalInbox.serviceEndpoint);
      expect(checkRole).toHaveBeenCalledWith(recipient.personalInbox.serviceEndpoint);
      expect(checkRole).not.toHaveBeenCalledWith(oldPersonal);
      const mapping = new Map<string, string>(lines.map(s => JSON.parse(s)).filter(s => s.newUrl).map(s => [s.oldUrl, s.newUrl]));
      expect(mapping.size).toBe(2);
      const publicUrl = mapping.get(publicSource.url)!;
      const privateUrl = mapping.get(privateSource.url)!;
      expect(publicUrl).not.toBe(publicSource.url);
      expect(privateUrl).not.toBe(privateSource.url);
      const graffiti = new GraffitiDecentralized({ defaultInboxEndpoints: writer.sharedInboxes.map(s => s.serviceEndpoint) });
      await expect(graffiti.get(publicUrl, {})).resolves.toMatchObject({ value: publicSource.value, channels: [] });
      const all = [];
      for await (const result of graffiti.discover([publicSource.channels[0]], {})) all.push(result);
      expect(all).toEqual([{ object: { actor: owner.actor, url: publicUrl, value: publicSource.value, channels: [publicSource.channels[0]] } }]);

      const tag = await publicInboxTag({ channel: privateSource.channels[0] }, reader.actor);
      const personal = await inboxes.query(recipient.personalInbox.serviceEndpoint, { tags: [tag], schema: {} }, recipient.personalInbox.token);
      const result = personal.results.find(r => r.m.o.url === privateUrl)!.m;
      const metadata = decode<{ a: Uint8Array; k: string; r: 0 }>(result.m);
      expect(Object.keys(metadata).sort()).toEqual(["a", "k", "r"]);
      expect(result.o).toMatchObject({ channels: [], allowed: [reader.actor] });
      const stored = await buckets.get(writer.storageBucket.serviceEndpoint, metadata.k);
      await expect(formatter.validate(result.o, stored, { recipient: reader.actor, allowedTicket: metadata.a }, metadata.r)).resolves.toBeDefined();
      expect(await readOldRecord(oldBucket, privateSource.key, 32 * 1024)).toEqual(privateSource.bytes);

      const published = await readdir(journal);
      const put = vi.spyOn(StorageBuckets.prototype, "put");
      try {
        const repeated: string[] = [];
        await migrateAssertions(config, journal, line => repeated.push(line));
        expect(repeated.map(s => JSON.parse(s).newUrl).sort()).toEqual([...mapping.values()].sort());
        expect(put).not.toHaveBeenCalled();
        const corrupt = await oldPost(undefined, "signature");
        const incomplete = await oldPost(undefined, "names");
        const wrongTicket = await oldPost([reader.actor], "ticket");
        put.mockClear();
        const errors: string[] = [];
        await expect(migrateAssertions(config, journal, line => errors.push(line))).rejects.toThrow("could not be migrated");
        expect(errors.map(s => JSON.parse(s))).toContainEqual({ failed: corrupt.url, reason: "invalid original channel signature" });
        expect(errors.map(s => JSON.parse(s))).toContainEqual({ failed: incomplete.url, reason: "complete original channel list required" });
        expect(errors.map(s => JSON.parse(s))).toContainEqual({ failed: wrongTicket.url, reason: "invalid original recipient ticket" });
        expect(await readdir(journal)).toEqual(published);
        expect(put).not.toHaveBeenCalled();
      } finally { put.mockRestore(); }
    });
  });
}
