import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { encode, decode } from "@ipld/dag-cbor";
import { getPublicKeyAsync, signAsync } from "@noble/ed25519";
import { randomBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/webcrypto.js";
import { migrateAssertions } from "../scripts/migrate-assertions.mjs";
import { StorageBuckets } from "../src/1-services/3-storage-buckets";
import { Inboxes } from "../src/1-services/4-inboxes";
import { publicInboxTag } from "../src/1-services/plain-inbox-tags";
import { StringEncoder, STRING_ENCODER_METHOD_BASE64URL } from "../src/2-primitives/1-string-encoding";
import { ContentAddresses, CONTENT_ADDRESS_METHOD_SHA256 } from "../src/2-primitives/2-content-addresses";
import { AllowedAttestations, ALLOWED_ATTESTATION_METHOD_HMAC_SHA256 } from "../src/2-primitives/4-allowed-attestations";
import { encodeObjectUrl, ObjectEncoding } from "../src/3-protocol/3-object-encoding";
import { GraffitiDecentralized } from "../src/3-protocol/5-graffiti";
import { DecentralizedTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "./environment";

const env = new DecentralizedTestEnvironment();
const [owner, reader] = decentralizedTestUsers;
const inboxes = new Inboxes();
const buckets = new StorageBuckets();
const strings = new StringEncoder();
const contentAddresses = new ContentAddresses();
const allowedAttestations = new AllowedAttestations();
const formatter = new ObjectEncoding({ stringEncoder: strings, contentAddresses, allowedAttestations });
const config = {
  actor: owner.actor, sourceToken: owner.token,
  tokens: Object.fromEntries([owner.bucketEndpoint, owner.inboxEndpoint, decentralizedSharedInbox].map(s => [s, owner.token])),
};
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
  await buckets.put(owner.bucketEndpoint, key, bytes, owner.token);
  if (corrupt === "ticket") tickets![0].ticket[3] ^= 1;
  const id = await inboxes.send(owner.inboxEndpoint, {
    o: { actor: owner.actor, url, channels: corrupt === "names" ? [] : channels, value, ...(allowed && { allowed }) },
    t: [utf8.encode(url), ...tags], m: encode({ k: key, r: 0, ...(tickets && { s: tickets.map(t => t.ticket) }) }),
  });
  await inboxes.pin(owner.inboxEndpoint, [id], owner.token);
  return { url, key, bytes, value, channels };
}

export function assertionMigrationTests() {
  describe("Assertion migration", () => {
    let journal: string;
    beforeAll(async () => {
      journal = await mkdtemp(join(tmpdir(), "graffiti-assertions-"));
      await env.start();
    });
    afterAll(async () => {
      await env.stop();
      await rm(journal, { recursive: true, force: true });
    });

    test("reissues verified records, resumes a partial publication and rejects invalid signatures", async () => {
      const publicSource = await oldPost();
      const privateSource = await oldPost([reader.actor, owner.actor]);
      const lines: string[] = [];
      const pin = vi.spyOn(Inboxes.prototype, "pin").mockRejectedValueOnce(new Error("temporary pin failure"));
      try {
        await expect(migrateAssertions(config, journal, line => lines.push(line))).rejects.toThrow("could not be migrated");
      } finally { pin.mockRestore(); }
      await migrateAssertions(config, journal, line => lines.push(line));

      const mapping = new Map<string, string>(lines.map(s => JSON.parse(s)).filter(s => s.newUrl).map(s => [s.oldUrl, s.newUrl]));
      expect(mapping.size).toBe(2);
      const publicUrl = mapping.get(publicSource.url)!;
      const privateUrl = mapping.get(privateSource.url)!;
      expect(publicUrl).not.toBe(publicSource.url);
      expect(privateUrl).not.toBe(privateSource.url);
      const graffiti = new GraffitiDecentralized({ defaultInboxEndpoints: [decentralizedSharedInbox] });
      await expect(graffiti.get(publicUrl, {})).resolves.toMatchObject({ value: publicSource.value, channels: [] });
      const all = [];
      for await (const result of graffiti.discover([publicSource.channels[0]], {})) all.push(result);
      expect(all).toEqual([{ object: { actor: owner.actor, url: publicUrl, value: publicSource.value, channels: [publicSource.channels[0]] } }]);

      const tag = await publicInboxTag({ channel: privateSource.channels[0] }, reader.actor);
      const personal = await inboxes.query(reader.inboxEndpoint, { tags: [tag], schema: {} }, reader.token);
      const result = personal.results.find(r => r.m.o.url === privateUrl)!.m;
      const metadata = decode<{ a: Uint8Array; k: string; r: 0 }>(result.m);
      expect(Object.keys(metadata).sort()).toEqual(["a", "k", "r"]);
      expect(result.o).toMatchObject({ channels: [], allowed: [reader.actor] });
      const stored = await buckets.get(owner.bucketEndpoint, metadata.k);
      await expect(formatter.validate(result.o, stored, { recipient: reader.actor, allowedTicket: metadata.a }, metadata.r)).resolves.toBeDefined();
      expect(await buckets.get(owner.bucketEndpoint, privateSource.key)).toEqual(privateSource.bytes);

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
