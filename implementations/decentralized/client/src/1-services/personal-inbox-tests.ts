import { afterEach, describe, expect, test, vi } from "vitest";
import { decode, encode } from "@ipld/dag-cbor";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { Inboxes, type Message } from "./4-inboxes";
import { PersonalInbox, sealPersonalMessage } from "./personal-inbox";
import { generateInboxCredential, PersonalInboxAuth } from "./personal-inbox-auth";
import { personalEndpoint, PERSONAL_TYPE } from "./personal-inbox-format";
import { DecentralizedIdentifiers } from "./2-dids";
import { Sessions } from "../3-protocol/1-sessions/sessions";
import { GraffitiDecentralized } from "../3-protocol/5-graffiti";
import { mockCacheStorage } from "../3-protocol/4-discovery/cache-tests";
import { DecentralizedTestEnvironment, decentralizedSharedInbox, decentralizedTestUsers } from "../../test/environment";

const origin = new URL(decentralizedSharedInbox).origin;
const testMessage: Message<{}> = {
  t: [Uint8Array.of(1), Uint8Array.of(3)], o: {
    url: "graffiti:private-object", actor: "did:web:sender.test", channels: [],
    value: { time: 42, text: "private message" }, allowed: ["did:web:reader.test"],
  }, m: new TextEncoder().encode("private-bucket-key"),
};

export function personalInboxTests(environment: DecentralizedTestEnvironment) {
  describe("Sealed personal inbox service", () => {
    afterEach(() => vi.unstubAllGlobals());

    test("filters decrypted pages, binds resumable cursors to their grant and ignores malformed mail", async () => {
      const credentials = await generateInboxCredential();
      const other = await generateInboxCredential();
      const endpoint = personalEndpoint(`${origin}/i/${credentials.serviceId}`)!;
      const foreign = personalEndpoint(`${origin}/i/${other.serviceId}`)!;
      const recover = vi.fn(async () => credentials.recovery);
      const service = new PersonalInbox(new PersonalInboxAuth(recover));
      const sealed = await service.seal(endpoint, testMessage);
      expect(sealed).toEqual(await service.seal(endpoint, testMessage));
      const independentlySealed = await sealPersonalMessage(endpoint, testMessage);
      expect(independentlySealed.m).not.toEqual(sealed.m);
      expect(sealed.o).toEqual({ url: PERSONAL_TYPE, actor: PERSONAL_TYPE, channels: [], value: {} });
      expect(sealed.t).toEqual([]);
      const bad = { ...sealed, m: new Uint8Array([1]) };
      const wrongInbox = await sealPersonalMessage(foreign, testMessage);
      const read = vi.fn(async (_url: string, _token: string, next?: string) => ({
        cursor: next ? "tail" : "next", hasMore: !next, results: [
          { id: "invalid", m: bad }, { id: "plaintext", m: testMessage },
          { id: "different-key", m: wrongInbox }, { id: next ? "2" : "1", m: sealed, p: true },
        ],
      }));
      const query = { tags: [Uint8Array.of(3)], schema: {
        properties: { value: { properties: { time: { minimum: 40 } }, required: ["time"] } },
      } } as const;
      const first = await service.read(endpoint, "query", { ...query, tags: [...query.tags] }, "owner", read);
      expect(first.results).toEqual([{ id: "1", m: testMessage, p: true }]);
      expect(first.hasMore).toBe(true);
      expect((await service.read(endpoint, "query", { cursor: first.cursor }, "owner", read)).results[0].id).toBe("2");
      expect(read.mock.calls.map(call => call.slice(0, 3))).toEqual([[endpoint.url, "owner", undefined], [endpoint.url, "owner", "next"]]);
      for (const filter of [
        { tags: [], schema: {} },
        { tags: [Uint8Array.of(9)], schema: {} },
        { tags: [Uint8Array.of(3)], schema: { properties: { value: { properties: { time: { minimum: 43 } } } } } },
      ]) expect((await service.read(endpoint, "query", filter, "owner", read)).results).toEqual([]);
      expect(read).toHaveBeenCalledTimes(2); // different schemas reused the first full encrypted page
      expect(recover).toHaveBeenCalledOnce();
      for (const [owner, url, mode] of [["other", endpoint, "query"], ["owner", foreign, "query"], ["owner", endpoint, "export"]] as const) {
        await expect(service.read(url, mode, { cursor: first.cursor }, owner, read)).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      }
      await expect(service.read(endpoint, "query", { cursor: "garbage" }, "owner", read)).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      await expect(service.read(endpoint, "query", { tags: [], schema: {} }, null, read)).rejects.toThrow("owner authorization");
      const otherReader = new PersonalInbox(new PersonalInboxAuth(async () => other.recovery));
      await expect(otherReader.read(endpoint, "export", {}, "owner", read)).rejects.toThrow("does not match");
      for (const path of [endpoint.url + "/", endpoint.url.replace("personal-v1", "personal-v2")]) {
        expect(() => personalEndpoint(path)).toThrow();
      }
    });

    test("recovers inside the Cache API partition and keeps the private JWK out of its contents", async () => {
      const store = mockCacheStorage();
      const { serviceId, recovery } = await generateInboxCredential();
      const endpoint = `${origin}/i/${serviceId}`;
      const auth = new PersonalInboxAuth(async () => recovery);
      const descriptor = personalEndpoint(endpoint)!;
      const sent = await new PersonalInbox().seal(descriptor, testMessage);
      expect(await new PersonalInbox().seal(descriptor, testMessage)).toEqual(sent);
      const unlocked = await auth.ownerKey(endpoint, serviceId, "bearer-1");
      expect(unlocked.extractable).toBe(false);
      const entries = store("graffiti-personal-inbox-keys-v1").entries;
      const [[url, response]] = [...entries];
      expect(url).not.toContain("bearer-1");
      expect(await response.clone().text()).not.toContain(JSON.parse(recovery).key.d);
      const fresh = new PersonalInboxAuth(async () => { throw Error("recovery file required"); });
      expect((await fresh.ownerKey(endpoint, serviceId, "bearer-1")).type).toBe("private");
      await expect(fresh.ownerKey(endpoint, serviceId, "bearer-2")).rejects.toThrow("recovery file required");
    });

    test("provisions a public ID that the existing OAuth service can grant", async () => {
      const db = await environment.database();
      const id = 302, now = Date.now();
      const secret = crypto.getRandomValues(new Uint8Array(32));
      const token = `${id}.${Buffer.from(secret).toString("base64url")}`;
      await db.prepare("INSERT INTO accounts (account_id, created_at) VALUES (?, ?)").bind(id, now).run();
      await db.prepare("INSERT INTO sessions (session_id, account_id, secret_hash, last_verified_at, created_at, kind) VALUES (?, ?, ?, ?, ?, 'browser')")
        .bind(id, id, new Uint8Array(await crypto.subtle.digest("SHA-256", secret)), now, now).run();
      const headers = { Cookie: `account_${id}=${token}`, "X-Graffiti-Account": String(id), "Content-Type": "application/json", Origin: origin };
      const create = (body: object) => fetch(origin + "/app/service-instances/inbox/create", { method: "POST", headers, body: JSON.stringify(body) });
      const { serviceId } = await generateInboxCredential();
      expect((await create({})).status).toBe(400);
      expect((await create({ serviceId: "graffiti-personal-v2.bad" })).status).toBe(400);
      const created = await create({ serviceId });
      expect(created.status).toBe(200);
      expect(await created.json()).toMatchObject({ serviceId });
      const authorized = await fetch(origin + "/app/oauth/authorize", { method: "POST", headers, body: JSON.stringify({
        redirect_uri: "https://client.example/callback", state: "personal", scope: [origin + "/i/" + serviceId],
      }) });
      expect(authorized.status).toBe(200);
    });

    test("sends nothing to an unsupported recipient or stale personal session", async () => {
      const [writer, reader] = decentralizedTestUsers;
      const legacy = "https://unmigrated.example/i/old";
      const original = DecentralizedIdentifiers.prototype.resolve;
      const resolved = vi.spyOn(DecentralizedIdentifiers.prototype, "resolve").mockImplementation(async function (this: DecentralizedIdentifiers, actor) {
        const doc = await original.call(this, actor);
        return actor === reader.actor ? { ...doc, service: doc.service?.map(s =>
          s.id === "#graffitiPersonalInbox" ? { ...s, serviceEndpoint: legacy } : s) } : doc;
      });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      class TestClient extends GraffitiDecentralized {
        savedPersonal() { return this.sessions.resolveSession(writer).personalInbox; }
      }
      const client = new TestClient({ defaultInboxEndpoints: [decentralizedSharedInbox] });
      const saved = client.savedPersonal();
      const before = saved.serviceEndpoint;
      try {
        const start = vi.mocked(fetch).mock.calls.length;
        await client.post({ value: { secret: true }, channels: ["private"], allowed: [reader.actor] }, writer);
        const requests = vi.mocked(fetch).mock.calls.slice(start).map(([input]) => input instanceof Request ? input.url : String(input));
        expect(requests.some(url => url.startsWith(legacy))).toBe(false);
        expect(logged).toHaveBeenCalledWith(expect.objectContaining({ message: "Personal inbox has no supported public key" }));

        // Simulate a persisted pre-cutover owner session. Validation precedes both storage and inbox writes.
        saved.serviceEndpoint = legacy;
        const sent = vi.mocked(fetch).mock.calls.length;
        await expect(client.post({ value: {}, channels: [] }, writer)).rejects.toThrow("no supported public key");
        expect(vi.mocked(fetch).mock.calls).toHaveLength(sent);
      } finally {
        saved.serviceEndpoint = before;
        logged.mockRestore();
        resolved.mockRestore();
      }
    });

    test("uses the unchanged post, discover, get, delete and pin contracts for a real recipient", async () => {
      const [writer, reader] = decentralizedTestUsers;
      const { serviceId, recovery } = await generateInboxCredential();
      const endpoint = `${origin}/i/${serviceId}`;
      const db = await environment.database();
      const rename = (id: string) => db.prepare("UPDATE inboxes SET inbox_id = ? WHERE account_id = ?").bind(id, reader.accountId).run();
      await rename(serviceId);
      mockCacheStorage();
      const originalResolve = DecentralizedIdentifiers.prototype.resolve;
      const did = vi.spyOn(DecentralizedIdentifiers.prototype, "resolve").mockImplementation(async function (this: DecentralizedIdentifiers, id) {
        const doc = await originalResolve.call(this, id);
        return id === reader.actor ? { ...doc, service: doc.service?.map(s =>
          s.id === "#graffitiPersonalInbox" ? { ...s, serviceEndpoint: endpoint } : s) } : doc;
      });
      const originalSession = Sessions.prototype.resolveSession;
      const session = vi.spyOn(Sessions.prototype, "resolveSession").mockImplementation(function (this: Sessions, user) {
        const record = originalSession.call(this, user);
        return user.actor === reader.actor ? { ...record, personalInbox: { ...record.personalInbox, serviceEndpoint: endpoint } } : record;
      });
      try {
        class TestClient extends GraffitiDecentralized {
          inboxGrant(actor: string) { return this.sessions.resolveSession({ actor }).personalInbox.token; }
        }
        const graffiti = new TestClient({ defaultInboxEndpoints: [decentralizedSharedInbox] });
        const grant = graffiti.inboxGrant(reader.actor);
        await new PersonalInboxAuth(async () => recovery).ownerKey(endpoint, serviceId, grant);
        const known = "only-known-channel", hidden = "undisclosed-channel";
        const posted = await graffiti.post({ value: { time: 420 }, channels: [known, hidden], allowed: [reader.actor, writer.actor] }, writer);
        const inbox = new Inboxes();
        const mail = await inbox.export(endpoint, grant);
        const delivery = mail.results.find(row => row.m.o.url === posted.url)!;
        expect(delivery.m.o).toMatchObject({ channels: [], allowed: [reader.actor], value: { time: 420 } });
        const raw = await db.prepare("SELECT object, tags, metadata FROM inbox_messages WHERE message_id = ?")
          .bind(delivery.id).first<{ object: string; tags: ArrayBuffer; metadata: ArrayBuffer }>();
        expect(JSON.parse(raw!.object)).toMatchObject({ url: PERSONAL_TYPE, value: {} });
        expect(decode(new Uint8Array(raw!.tags))).toEqual([]);
        expect(Buffer.from(raw!.metadata).includes(Buffer.from(posted.url))).toBe(false);
        expect((await fetch(endpoint + "/send", { method: "PUT", body: encode({ m: testMessage }).slice() })).status).toBe(400);
        expect(await inbox.getAuthorizationEndpoint(endpoint)).toMatch(/^oauth2:/);
        await expect(inbox.export(endpoint, graffiti.inboxGrant(writer.actor))).rejects.toThrow();
        const schema = { properties: { value: { properties: { time: { minimum: 400 } }, required: ["time"] } } } as const;
        const found = [];
        for await (const result of graffiti.discover([known], schema, reader)) {
          if ("error" in result) throw result.error;
          if (!result.tombstone) found.push(result.object);
        }
        expect(found).toContainEqual({ ...posted, channels: [known], allowed: [reader.actor] });
        expect((await graffiti.get(posted.url, {}, { session: reader })).value).toEqual({ time: 420 });
        expect((await inbox.export(endpoint, grant)).results.find(row => row.id === delivery.id)?.p).toBe(true);
        await graffiti.delete(posted.url, writer);
        const removed = [];
        for await (const item of graffiti.discover([known], schema, reader)) {
          if ("error" in item) throw item.error;
          if (item.tombstone) removed.push(item.object);
        }
        expect(removed).toContainEqual({ ...posted, channels: [known], allowed: [reader.actor] });
        const final = await inbox.export(endpoint, grant);
        expect(final.results.find(row => row.id === delivery.id)?.p).toBe(false);
      } finally {
        did.mockRestore(); session.mockRestore();
        await rename(reader.inboxId);
      }
    });
  });
}
