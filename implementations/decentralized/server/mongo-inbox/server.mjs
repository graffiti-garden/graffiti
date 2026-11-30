import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { decode, encode } from "@ipld/dag-cbor";
import { MongoClient } from "mongodb";
import { InboxError } from "./protocol.mjs";
import { SharedInboxStore } from "./store.mjs";

const MAX_REQUEST = 8 * 1024 * 1024;
const OPERATIONS = new Set(["keys", "send", "query", "pin", "unpin"]);

async function readBody(request) {
  if (Number(request.headers["content-length"]) > MAX_REQUEST) throw new InboxError(413, "Body too large");
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_REQUEST) throw new InboxError(413, "Body too large");
    chunks.push(chunk);
  }
  try {
    return decode(Buffer.concat(chunks, size));
  } catch {
    throw new InboxError(400, "Invalid CBOR");
  }
}

const digest = (value) => createHash("sha256").update(value).digest();

export function inboxHttpServer(store, token) {
  if (typeof token !== "string" || token.length < 32) throw new Error("Set a shared inbox proxy token of at least 32 characters");
  const expected = digest("Bearer " + token);
  return createServer(async (request, response) => {
    try {
      if (!timingSafeEqual(expected, digest(request.headers.authorization ?? ""))) {
        throw new InboxError(401, "Invalid proxy credential");
      }
      const operation = request.url.slice(1);
      if (request.method !== "POST" || !OPERATIONS.has(operation)) throw new InboxError(404, "Unknown operation");
      if (request.headers["content-type"] !== "application/cbor") throw new InboxError(415, "Expected CBOR");
      const accountHeader = request.headers["x-graffiti-account"];
      const account = accountHeader === undefined ? undefined : Number(accountHeader);
      const reply = await store.handle(operation, await readBody(request), account);
      const output = reply.body === undefined ? undefined : encode(reply.body);
      response.writeHead(reply.status, { "content-type": "application/cbor", "cache-control": "no-store" });
      response.end(output);
    } catch (error) {
      request.resume();
      const status = error instanceof InboxError ? error.status : 500;
      if (status === 500) console.error("Encrypted inbox request failed", error.codeName ?? error.name);
      response.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
      response.end(status === 500 ? "Encrypted inbox operation failed" : error.message);
    }
  });
}

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("Set MONGODB_URI for the encrypted shared inbox");
  const client = new MongoClient(process.env.MONGODB_URI, { readPreference: "primary", readConcern: { level: "majority" } });
  const db = client.db(process.env.MONGODB_DB || "graffiti_shared_inbox");
  const store = new SharedInboxStore(db);
  const server = inboxHttpServer(store, process.env.SHARED_INBOX_QE_TOKEN);
  await store.initialize();
  let collection;
  const timer = setInterval(() => {
    collection ??= store.collectExpired()
      .catch((error) => console.error("Encrypted inbox expiration failed", error.codeName ?? error.name))
      .finally(() => { collection = undefined; });
  }, 60_000);
  timer.unref();
  server.listen(Number(process.env.PORT || 8788), process.env.HOST || "127.0.0.1");
  function stop() {
    clearInterval(timer);
    server.close(async () => {
      await collection;
      await client.close();
    });
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error("Could not start encrypted shared inbox", error.message);
    process.exit(1);
  });
}
