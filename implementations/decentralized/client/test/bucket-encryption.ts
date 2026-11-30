import { describe, expect, test, vi } from "vitest";
import { decode, encode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { StorageBuckets } from "../src/1-services/3-storage-buckets";
import { bucketItem, openBucketValue, sealBucketValue, unwrapItemKey } from "../src/1-services/bucket-crypto";
import { authorizeWithRecoveryCode, createRecoveryCode, ownerCredentials } from "../src/1-services/owner-authorization";
import { bearerToken, fetchWithErrorHandling, ownerAuthorization } from "../src/1-services/utilities";
import * as recoveryDialog from "../src/1-services/owner-recovery-dialog";
import { mockCacheStorage } from "../src/3-protocol/4-discovery/cache-tests";
import { migrateBucket } from "../migrations/migrate-bucket";
import { DecentralizedTestEnvironment } from "./environment";

export function bucketEncryptionTests(environment: DecentralizedTestEnvironment) {
  const buckets = new StorageBuckets();
  let nextAccount = 10;

  async function freshBucket() {
    const id = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const db = await environment.database();
    const account = nextAccount++;
    const now = Date.now();
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", secret));
    await db.batch([
      db.prepare("INSERT INTO accounts (account_id, created_at) VALUES (?, ?)").bind(account, now),
      db.prepare("INSERT INTO sessions (session_id, account_id, secret_hash, last_verified_at, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)").bind(account, account, hash, now, now, "oauth"),
      db.prepare("INSERT INTO storage_buckets (bucket_id, account_id, created_at) VALUES (?, ?, ?)").bind(id, account, now),
    ]);
    return { endpoint: "https://localhost:5173/s/" + id, token: account + "." + Buffer.from(secret).toString("base64url") };
  }

  describe("Encrypted bucket service", () => {
    test("keeps original keys and plaintext off the wire; authenticates reads and exports in their bucket", async () => {
      const [owner, second] = await Promise.all([freshBucket(), freshBucket()]);
      const endpoint = owner.endpoint, other = second.endpoint;
      const code = await createRecoveryCode();
      const auth = await authorizeWithRecoveryCode(owner.token, code);
      const key = crypto.randomUUID();
      const value = new TextEncoder().encode("Only holders of the storage key can read me");
      const item = await bucketItem(endpoint, key);
      const otherItem = await bucketItem(other, key);
      expect(item.locator).not.toBe(otherItem.locator);
      const original = globalThis.fetch;
      const requests: Request[] = [];
      globalThis.fetch = (input, init) => {
        requests.push(new Request(input, init));
        return original(input, init);
      };
      try {
        await buckets.put(endpoint, key, value, auth);
        await buckets.put(other, key, value, await authorizeWithRecoveryCode(second.token, code));
        expect(await buckets.get(endpoint, key)).toEqual(value);
        expect(await Array.fromAsync(buckets.export(endpoint, auth))).toEqual([{ key }]);
        const put = requests[0];
        const wire = new Uint8Array(await put.arrayBuffer());
        expect(put.url).toBe(endpoint + "/v1/value/" + item.locator);
        expect(put.headers.get("Authorization")).toBe("Bearer " + owner.token);
        expect(put.headers.get("Graffiti-Bucket-Owner")).not.toBe(requests[1].headers.get("Graffiti-Bucket-Owner"));
        expect(wire.byteLength).toBe(value.byteLength + 29);
        for (const secret of [key, code, new TextDecoder().decode(value), auth]) {
          expect(put.url + JSON.stringify([...put.headers]) + new TextDecoder().decode(wire)).not.toContain(secret);
        }
        expect((await openBucketValue(item, wire))).toEqual(value);
        expect(new Uint8Array(await sealBucketValue(item, value))).not.toEqual(wire);
        wire[wire.length - 1] ^= 1;
        await expect(openBucketValue(item, wire)).rejects.toThrow();
        const wrapped = put.headers.get("Graffiti-Bucket-Export-Key")!;
        const privateKey = await ownerCredentials.privateKey(auth);
        await expect(unwrapItemKey(other, otherItem.locator, wrapped, privateKey)).rejects.toThrow();
        await expect(unwrapItemKey(endpoint, item.locator, wrapped, await ownerCredentials.privateKey(
          await authorizeWithRecoveryCode(owner.token, await createRecoveryCode()),
        ))).rejects.toThrow();
        await expect(buckets.get(endpoint, crypto.randomUUID())).rejects.toThrow(GraffitiErrorNotFound);
      } finally {
        globalThis.fetch = original;
      }
    });

    test("reads the v1 locator and ciphertext produced by WebCrypto HKDF", async () => {
      const item = bucketItem("https://bucket.example/vectors", "portable-bucket-format-test");
      expect(item.locator).toBe("b1.l-btdDJFqOEQe9vEx_8qomOMHlet42kbDILZdr941WY");
      const wire = Buffer.from("AQcHBwcHBwcHBwcHB2GW9dr3QIeZcEmArdHvOhuwaDvp9FVYpAg", "base64url");
      expect(new TextDecoder().decode(await openBucketValue(item, wire))).toBe("bucket v1");
    });

    test("an unupgraded server never receives a clear write or fallback lookup", async () => {
      const endpoint = "https://legacy.example/bucket";
      const key = crypto.randomUUID();
      const auth = await authorizeWithRecoveryCode("bearer", await createRecoveryCode());
      const original = globalThis.fetch;
      const paths: string[] = [];
      globalThis.fetch = async (input) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
        paths.push(path);
        return path.includes("/v1/") ? new Response(null, { status: 404 }) : new Response("legacy plaintext");
      };
      try {
        await expect(buckets.put(endpoint, key, new Uint8Array([1]), auth)).rejects.toThrow(GraffitiErrorNotFound);
        await expect(buckets.get(endpoint, key)).rejects.toThrow(GraffitiErrorNotFound);
        await expect(Array.fromAsync(buckets.export(endpoint, auth))).rejects.toThrow(GraffitiErrorNotFound);
        expect(paths).toHaveLength(3);
        expect(paths.every(path => path.includes("/v1/") && !path.includes(key))).toBe(true);
      } finally { globalThis.fetch = original; }
    });

    test("unwraps service authorization at the HTTP boundary and preserves caller-owned headers", async () => {
      const auth = await authorizeWithRecoveryCode("ordinary-bearer", await createRecoveryCode());
      const headers = new Headers({ Authorization: "Bearer " + auth, "X-Extra": "keep" });
      const original = globalThis.fetch;
      const requests: Request[] = [];
      globalThis.fetch = async (input, init) => { requests.push(new Request(input, init)); return new Response(null); };
      try {
        const request = new Request("https://service.example/test", { headers });
        await fetchWithErrorHandling(request);
        await fetchWithErrorHandling(request, { headers: { Authorization: "bearer " + auth, "X-Extra": "replacement" } });
        await fetchWithErrorHandling(request, { headers: { Authorization: "Basic unaffected" } });
        expect(requests.map(value => value.headers.get("Authorization"))).toEqual([
          "Bearer ordinary-bearer", "Bearer ordinary-bearer", "Basic unaffected",
        ]);
        expect(requests.map(value => value.headers.get("X-Extra"))).toEqual(["keep", "replacement", null]);
        expect(request.headers.get("Authorization")).toBe("Bearer " + auth);
        expect(headers.get("Authorization")).toBe("Bearer " + auth);
      } finally { globalThis.fetch = original; }
    });

    test("retains owner export across bearer rotation, restored sessions, and a fresh guard cache", async () => {
      const owner = await freshBucket();
      const endpoint = owner.endpoint;
      const code = await createRecoveryCode();
      const other = await createRecoveryCode();
      const ask = vi.spyOn(recoveryDialog, "askRecoveryCode").mockResolvedValue(code);
      vi.stubGlobal("window", {});
      mockCacheStorage();
      try {
        const first = await ownerCredentials.grant("first-bearer", "account");
        const restored = JSON.parse(JSON.stringify(await ownerCredentials.grant(owner.token, "account"))) as string;
        expect(ownerAuthorization(restored).publicBytes).toEqual(ownerAuthorization(first).publicBytes);
        expect(bearerToken(restored)).toBe(owner.token);
        expect(JSON.stringify(restored)).not.toContain(code);
        expect(ask).toHaveBeenCalledExactlyOnceWith(true);
        const original = crypto.randomUUID();
        const next = crypto.randomUUID();
        await buckets.put(endpoint, original, new Uint8Array([1]), restored);

        // The guard can write with its restored cookie before importing any secret.
        mockCacheStorage();
        await buckets.put(endpoint, next, new Uint8Array([2]), restored);
        expect(ask).toHaveBeenCalledTimes(1);
        ask.mockResolvedValueOnce(other);
        const wrong = await ownerCredentials.grant(owner.token, "new-partition-account");
        await expect(buckets.put(endpoint, original, new Uint8Array([0]), wrong)).rejects.toThrow("another account recovery code");
        expect(await buckets.get(endpoint, original)).toEqual(new Uint8Array([1]));
        ask.mockResolvedValueOnce(other);
        await expect(Array.fromAsync(buckets.export(endpoint, restored))).rejects.toThrow("does not match");
        expect(ask).toHaveBeenLastCalledWith(false);
        expect((await Array.fromAsync(buckets.export(endpoint, restored))).map(row => row.key).sort())
          .toEqual([original, next].sort());
        expect(ask).toHaveBeenCalledTimes(4);
        const repaired = await ownerCredentials.grant(owner.token, "new-partition-account");
        expect(ask).toHaveBeenLastCalledWith(false);
        expect(repaired).toBe(restored);
        await buckets.delete(endpoint, original, restored);
        expect(await Array.fromAsync(buckets.export(endpoint, restored))).toEqual([{ key: next }]);
        expect(ask).toHaveBeenCalledTimes(5);
      } finally {
        ask.mockRestore();
        vi.unstubAllGlobals();
      }
    });

    test.each(["open", "match", "put", "locks"] as const)("recovers for one page when browser storage blocks %s", async (operation) => {
      const owner = await freshBucket();
      const code = await createRecoveryCode();
      const key = crypto.randomUUID();
      const denied = new DOMException("Storage blocked", "SecurityError");
      const cache = { match: vi.fn(), put: vi.fn() };
      const open = vi.fn(async () => cache);
      if (operation === "open" || operation === "locks") open.mockRejectedValue(denied);
      else cache[operation].mockRejectedValue(denied);
      vi.stubGlobal("window", {});
      vi.stubGlobal("caches", { open });
      if (operation === "locks") vi.stubGlobal("navigator", { locks: { request: vi.fn().mockRejectedValue(denied) } });

      // A new module instance represents reloading the guard document.
      async function page() {
        vi.resetModules();
        const { ownerCredentials } = await import("../src/1-services/owner-authorization");
        const dialog = await import("../src/1-services/owner-recovery-dialog");
        const { StorageBuckets } = await import("../src/1-services/3-storage-buckets");
        return { ownerCredentials, buckets: new StorageBuckets(), ask: vi.spyOn(dialog, "askRecoveryCode").mockResolvedValue(code) };
      }

      try {
        const first = await page();
        const auth = await first.ownerCredentials.grant(owner.token, "blocked-partition");
        await first.buckets.put(owner.endpoint, key, new Uint8Array([1]), auth);
        expect(await Array.fromAsync(first.buckets.export(owner.endpoint, auth))).toEqual([{ key }]);
        expect(await first.ownerCredentials.grant(owner.token, "blocked-partition")).toBe(auth);
        expect(first.ask).toHaveBeenCalledExactlyOnceWith(true);

        const next = await page();
        next.ask.mockResolvedValueOnce(await createRecoveryCode());
        await expect(Array.fromAsync(next.buckets.export(owner.endpoint, auth))).rejects.toThrow("does not match");
        expect(await Array.fromAsync(next.buckets.export(owner.endpoint, auth))).toEqual([{ key }]);
        expect(await Array.fromAsync(next.buckets.export(owner.endpoint, auth))).toEqual([{ key }]);
        expect(next.ask.mock.calls).toEqual([[false], [false]]);
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    });

    test("verified migration copies every legacy page, resumes, and refuses divergent existing bytes", async () => {
      const owner = await freshBucket();
      const destination = owner.endpoint;
      const source = "https://legacy.example/s/source";
      const code = await createRecoveryCode();
      const data = new Map([["label/?#", new Uint8Array([1, 2])], ["second", new Uint8Array(64 * 1024)]]);
      const original = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        if (!request.url.startsWith(source + "/")) return original(input, init);
        if (request.url === source + "/export") {
          expect(request.headers.get("Authorization")).toBe("Bearer old-scope");
          const { cursor } = decode<{ cursor?: string }>(await request.arrayBuffer());
          return new Response(encode({ keys: [cursor ? "second" : "label/?#"], cursor: cursor ? null : "pg2" }).slice());
        }
        const key = decodeURIComponent(request.url.slice((source + "/value/").length));
        const value = data.get(key);
        return value ? new Response(value.slice()) : new Response(null, { status: 404 });
      };
      try {
        const args = { source, destination, sourceBearer: "old-scope", destinationBearer: owner.token, recoveryCode: code };
        expect(await migrateBucket(args)).toEqual({ copied: 2, verified: 2 });
        expect(await migrateBucket(args)).toEqual({ copied: 0, verified: 2 });
        const changed = new Uint8Array([99]);
        await buckets.put(destination, "second", changed, await authorizeWithRecoveryCode(owner.token, code));
        await expect(migrateBucket(args)).rejects.toThrow("differs");
        expect(await buckets.get(destination, "second")).toEqual(changed);
      } finally { globalThis.fetch = original; }
    });
  });
}
