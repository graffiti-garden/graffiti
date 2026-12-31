import { build } from "esbuild";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { Resolver, type DIDDocument } from "did-resolver";
import { afterAll, beforeAll, vi, type MockInstance } from "vitest";
import { AuthorizationIssuers } from "../../../auth/oauth2/index.js";

const ORIGIN = "https://localhost:5173";
const SERVER_ROOT = fileURLToPath(new URL("../../../../../../../server/", import.meta.url));

function base64Id(byte: number) {
  return Buffer.alloc(32, byte).toString("base64url");
}

function createUser(index: number) {
  const secret = new Uint8Array(32).fill(index);
  const token = `${index}.${Buffer.from(secret).toString("base64url")}`;
  const bucketId = base64Id(index * 2);
  const inboxId = base64Id(index * 2 + 1);
  const handle = `localhost%3A5173:app:handles:handle:test${index}`;
  const actor = `did:plc:graffititestactor000000${index}`;

  return {
    actor,
    bucketEndpoint: `${ORIGIN}/s/${bucketId}`,
    bucketId,
    handle,
    handleDid: `did:web:${handle}`,
    inboxEndpoint: `${ORIGIN}/i/${inboxId}`,
    inboxId,
    secret,
    token,
    accountId: index,
  };
}

export const decentralizedTestUsers = [createUser(1), createUser(2)] as const;
export const decentralizedSharedInbox = `${ORIGIN}/i/shared`;

export function useCloudflareTestEnvironment() {
  const environment = new DecentralizedTestEnvironment();
  beforeAll(() => environment.start());
  afterAll(() => environment.stop());
  return environment;
}

export class DecentralizedTestEnvironment {
  private miniflare?: Miniflare;
  private temporaryDirectory?: string;
  private readonly mocks: MockInstance[] = [];

  async start({ mocks = true } = {}) {
    this.temporaryDirectory = await mkdtemp(
      join(tmpdir(), "graffiti-decentralized-test-"),
    );
    const workerBundle = join(this.temporaryDirectory, "worker.mjs");

    await build({
      bundle: true,
      entryPoints: [join(SERVER_ROOT, "worker/index.ts")],
      external: ["cloudflare:workers", "node:crypto"],
      format: "esm",
      outfile: workerBundle,
      platform: "browser",
      target: "esnext",
    });

    const script = await readFile(workerBundle, "utf8");
    this.miniflare = new Miniflare({
      bindings: { BASE_HOST: "localhost:5173" },
      compatibilityDate: "2025-12-26",
      // The client's pinned Miniflare predates the 2026-08-04 Node defaults.
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "graffiti-test-db" },
      durableObjects: { BUCKETS: { className: "Bucket", useSQLite: true } },
      modules: true,
      r2Buckets: { STORAGE: "graffiti-test-storage" },
      ratelimits: {
        PASSWORD_LIMITER: { namespace_id: "1001", simple: { limit: 10, period: 60 } },
      },
      script,
      scriptPath: "worker.mjs",
    });
    await this.miniflare.ready;

    const database = await this.miniflare.getD1Database("DB");
    for (const migration of [
      "0001.sql",
      "0002_handles_lowercase.sql",
      "0003_single_identity.sql",
      "0004_handle_reservations.sql",
      "0005_handles.sql",
      "0006_actors.sql",
      "0007_rename_user_to_account.sql",
      "0008_session_kinds.sql",
      "0009_inbox_pins.sql",
      "0010_remove_inbox_labels.sql",
      "0011_inbox_arrival.sql",
      "0012_inbox_retention.sql",
      "0013_inbox_object_cbor.sql",
      "0014_finalize_inbox_objects.sql",
      "0015_account_password.sql",
    ]) {
      const sql = await readFile(
        join(SERVER_ROOT, "migrations", migration),
        "utf8",
      );
      const statements = sql
        .replace(/^--.*$/gmu, "")
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
      // Match Wrangler: a migration, including any table rebuild, is atomic.
      await database.batch(statements.map((statement) => database.prepare(statement)));
    }

    const now = Date.now();
    for (const user of decentralizedTestUsers) {
      const hash = new Uint8Array(
        await crypto.subtle.digest("SHA-256", user.secret),
      );
      await database
        .prepare(
          "INSERT INTO accounts (account_id, created_at) VALUES (?, ?)",
        )
        .bind(user.accountId, now)
        .run();
      await database
        .prepare(
          "INSERT INTO sessions (session_id, account_id, secret_hash, last_verified_at, created_at, kind) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(user.accountId, user.accountId, hash, now, now, "browser")
        .run();
      await database
        .prepare(
          "INSERT INTO storage_buckets (bucket_id, account_id, created_at) VALUES (?, ?, ?)",
        )
        .bind(user.bucketId, user.accountId, now)
        .run();
      await database
        .prepare(
          "INSERT INTO inboxes (inbox_id, account_id, created_at) VALUES (?, ?, ?)",
        )
        .bind(user.inboxId, user.accountId, now)
        .run();
    }

    if (mocks) this.installMocks();
  }

  /** Route an isolated browser's requests to the same real worker used by unit tests. */
  async fetch(url: string, init: Parameters<Miniflare["dispatchFetch"]>[1]) {
    if (!this.miniflare) throw new Error("Miniflare did not start");
    return this.miniflare.dispatchFetch(url, init);
  }

  async stop() {
    for (const mock of this.mocks.reverse()) mock.mockRestore();
    this.mocks.length = 0;
    await this.miniflare?.dispose();
    this.miniflare = undefined;
    if (this.temporaryDirectory) {
      await rm(this.temporaryDirectory, { recursive: true, force: true });
      this.temporaryDirectory = undefined;
    }
  }

  async database() {
    if (!this.miniflare) throw new Error("Miniflare did not start");
    return this.miniflare.getD1Database("DB");
  }

  async inboxMessagesFor(url: string) {
    const db = await this.database();
    const { results } = await db.prepare(`
      SELECT m.message_id AS id, m.metadata, i.inbox_id, i.account_id AS owner, p.account_id AS sponsor
      FROM inbox_messages m JOIN inboxes i ON i.inbox_seq = m.inbox_seq
      JOIN inbox_message_tags t ON t.message_seq = m.message_seq
      LEFT JOIN inbox_message_pins p ON p.message_seq = m.message_seq
      WHERE t.tag = ?
      ORDER BY owner
    `).bind(new TextEncoder().encode(url)).all<{ id: string; metadata: number[]; inbox_id: string; owner: number; sponsor: number | null }>();
    return results;
  }

  async collectExpiredMessages() {
    if (!this.miniflare) throw new Error("Miniflare did not start");
    return (await this.miniflare.getWorker()).scheduled({ cron: "17 * * * *" });
  }

  async storedR2ObjectExists(key: string): Promise<boolean> {
    if (!this.miniflare) throw new Error("Miniflare did not start");
    const storage = await this.miniflare.getR2Bucket("STORAGE");
    return (await storage.head(key)) !== null;
  }

  private installMocks() {
    const documents = new Map<string, DIDDocument>();
    for (const user of decentralizedTestUsers) {
      documents.set(user.handleDid, {
        id: user.handleDid,
        alsoKnownAs: [user.actor],
      });
      documents.set(user.actor, {
        id: user.actor,
        alsoKnownAs: [user.handleDid],
        service: [
          {
            id: "#graffitiStorageBucket",
            type: "GraffitiStorageBucket",
            serviceEndpoint: user.bucketEndpoint,
          },
          {
            id: "#graffitiPersonalInbox",
            type: "GraffitiInbox",
            serviceEndpoint: user.inboxEndpoint,
          },
          {
            id: "#graffitiSharedInbox_0",
            type: "GraffitiInbox",
            serviceEndpoint: decentralizedSharedInbox,
          },
        ],
      });
    }

    this.mocks.push(
      vi.spyOn(Resolver.prototype, "resolve").mockImplementation(async (did) => ({
        didDocument: documents.get(did) ?? null,
        didDocumentMetadata: {},
        didResolutionMetadata: {},
      })),
    );

    const tokens = new Map(
      decentralizedTestUsers.map((user) => [user.actor, user.token]),
    );
    this.mocks.push(
      vi.spyOn(AuthorizationIssuers.prototype, "authorize").mockImplementation(async (_issuer, endpoints) => {
        const account = decentralizedTestUsers.find(user => endpoints.includes(user.bucketEndpoint));
        const token = account && tokens.get(account.actor);
        if (!token) throw new Error("Unknown test login");
        return { token };
      }),
      vi.spyOn(AuthorizationIssuers.prototype, "revoke").mockResolvedValue(undefined),
    );

    const miniflare = this.miniflare;
    if (!miniflare) throw new Error("Miniflare did not start");
    this.mocks.push(
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const body = request.body
          ? new Uint8Array(await request.arrayBuffer())
          : undefined;
        const headers = Object.fromEntries(request.headers);
        if (body) headers["content-length"] = String(body.byteLength);
        const response = await miniflare.dispatchFetch(request.url, {
          body,
          headers,
          method: request.method,
        });
        const responseBody = [204, 205, 304].includes(response.status)
          ? null
          : await response.arrayBuffer();
        return new Response(responseBody, {
          headers: Object.fromEntries(response.headers),
          status: response.status,
          statusText: response.statusText,
        });
      }),
    );
  }
}
