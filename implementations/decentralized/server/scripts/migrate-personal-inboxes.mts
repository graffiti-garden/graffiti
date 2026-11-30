import { DatabaseSync } from "node:sqlite";
import { link, open, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { generateInboxCredential } from "../../client/src/1-services/personal-inbox-auth";
import { fetchActorData } from "../worker/app/actors/helpers";
import { personalInboxMigration } from "./personal-inbox-migration.mts";

async function main([mode, input, destination, output]: string[]) {
  if (mode === "enroll" && input && destination && !output) {
    const old = new URL(input);
    if (old.protocol !== "https:" || !/^\/i\/[A-Za-z0-9_-]+$/.test(old.pathname) || old.search || old.hash) {
      throw new Error("Expected the previous personal inbox URL");
    }
    const { serviceId, recovery } = await generateInboxCredential();
    await writeFile(destination, recovery, { flag: "wx", mode: 0o600 });
    console.log(JSON.stringify({ type: "GraffitiInbox", endpoint: `${old.origin}/i/${serviceId}` }));
    return;
  }
  if (mode !== "migrate" || !input || !destination || !output) {
    throw new Error("Use enroll OLD_INBOX_URL PRIVATE_FILE or migrate SNAPSHOT.sqlite HTTPS_ORIGIN DELTA.sql");
  }
  const db = new DatabaseSync(resolve(input), { readOnly: true });
  const temporary = resolve(output) + "." + crypto.randomUUID() + ".tmp";
  const file = await open(temporary, "wx", 0o600);
  try {
    await personalInboxMigration(db, destination,
      async did => (await fetchActorData(did)).services?.graffitiPersonalInbox,
      async sql => { await file.writeFile(sql); });
    await file.close();
    await link(temporary, output); // Never replace an existing reviewed delta.
  } finally {
    db.close();
    await file.close();
    await unlink(temporary);
  }
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
