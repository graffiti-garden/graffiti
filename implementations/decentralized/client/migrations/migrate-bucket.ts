import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { decode, encode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { StorageBuckets } from "../src/1-services/3-storage-buckets";
import { authorizeWithRecoveryCode, createRecoveryCode } from "../src/1-services/owner-authorization";

function endpoint(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Expected an HTTPS bucket endpoint");
  }
  return url.href.replace(/\/$/, "");
}

function equal(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/** Run with a read-only legacy source and an exclusively controlled destination. */
export async function migrateBucket(input: {
  source: string; destination: string;
  sourceBearer: string; destinationBearer: string; recoveryCode: string;
}) {
  const source = endpoint(input.source);
  const destination = endpoint(input.destination);
  if (source === destination) throw new Error("Use a separate staged destination bucket");
  const auth = await authorizeWithRecoveryCode(input.destinationBearer, input.recoveryCode);
  const buckets = new StorageBuckets();
  const network = { credentials: "omit", redirect: "error", cache: "no-store" } as const;
  const cursors = new Set<string>();
  const sourceKeys = new Set<string>();
  let copied = 0, verified = 0, cursor: string | undefined;
  do {
    const response = await fetch(source + "/export", {
      ...network, method: "POST",
      headers: { Authorization: "Bearer " + input.sourceBearer, "Content-Type": "application/cbor" },
      body: encode(cursor ? { cursor } : {}).slice(),
    });
    if (!response.ok) throw new Error("Legacy bucket export failed (" + response.status + ")");
    const page = decode<{ keys: unknown[]; cursor: string | null }>(await response.arrayBuffer());
    if (!page || !Array.isArray(page.keys) || !(page.cursor === null || typeof page.cursor === "string" && page.cursor.length > 0)) {
      throw new Error("Invalid legacy bucket export");
    }
    for (const key of page.keys) {
      if (typeof key !== "string" || !key || key.length > 255 || !key.isWellFormed() || key === "." || key === "..") {
        throw new Error("Invalid legacy bucket key");
      }
      if (sourceKeys.has(key)) throw new Error("Repeated legacy bucket key");
      sourceKeys.add(key);
      const response = await fetch(source + "/value/" + encodeURIComponent(key), network);
      if (!response.ok) throw new Error("Legacy value read failed (" + response.status + ")");
      const original = new Uint8Array(await response.arrayBuffer());
      let restored: Uint8Array;
      try {
        restored = await buckets.get(destination, key);
      } catch (error) {
        if (!(error instanceof GraffitiErrorNotFound)) throw error;
        await buckets.put(destination, key, original, auth);
        restored = await buckets.get(destination, key);
        copied++;
      }
      if (!equal(original, restored)) throw new Error("Destination differs from the source. No existing item was overwritten.");
      verified++;
    }
    cursor = page.cursor ?? undefined;
    if (cursor && cursors.has(cursor)) throw new Error("Repeated legacy export cursor");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  // Verify that every copied key can also be recovered from the destination's
  // owner export. Fail before cutover if it uses another owner's credential.
  for await (const { key } of buckets.export(destination, auth)) {
    if (!sourceKeys.delete(key)) throw new Error("Destination export contains an unexpected key");
  }
  if (sourceKeys.size) throw new Error("Destination export is missing source keys");
  return { copied, verified };
}

async function main() {
  const { values } = parseArgs({ options: {
    source: { type: "string" }, destination: { type: "string" },
    "source-token-file": { type: "string" }, "destination-token-file": { type: "string" },
    "recovery-code-file": { type: "string" }, "new-code-file": { type: "string" },
  } });
  async function secret(path?: string) {
    if (!path) throw new Error("Supply both token files and the recovery code file");
    const contents = (await readFile(path, "utf8")).trim();
    if (!contents) throw new Error("Empty credential file");
    return contents;
  }
  if (values["new-code-file"]) {
    if (Object.keys(values).length !== 1) throw new Error("Use --new-code-file by itself");
    await writeFile(values["new-code-file"], (await createRecoveryCode()) + "\n", { mode: 0o600, flag: "wx" });
    console.log("Saved a new recovery code. Keep a backup in your password manager.");
    return;
  }
  if (!values.source || !values.destination) throw new Error("Supply --source and --destination");
  const { copied, verified } = await migrateBucket({
    source: values.source, destination: values.destination,
    sourceBearer: await secret(values["source-token-file"]),
    destinationBearer: await secret(values["destination-token-file"]),
    recoveryCode: await secret(values["recovery-code-file"]),
  });
  console.log("Copied %d items and verified %d.", copied, verified);
}

if (typeof require !== "undefined" && require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
