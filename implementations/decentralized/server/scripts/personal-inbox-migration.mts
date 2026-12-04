import type { DatabaseSync } from "node:sqlite";
import { decode, encode } from "@ipld/dag-cbor";
import type { Message } from "../../client/src/1-services/4-inboxes";
import { personalEndpoint } from "../../client/src/1-services/personal-inbox-format";
import { addressedTo, sealPersonalMessage } from "../../client/src/1-services/personal-inbox";

type Published = (did: string) => Promise<{ type: string; endpoint: string } | undefined>;
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const blob = (bytes: Uint8Array) => `X'${Buffer.from(bytes).toString("hex")}'`;

/** Generate a delta for a frozen snapshot. Use the key published by the account's own DID. */
export async function personalInboxMigration(
  db: DatabaseSync, origin: string, publish: Published, emit: (sql: string) => Promise<void>,
) {
  if (new URL(origin).origin !== origin || !origin.startsWith("https://")) throw new Error("Expected an HTTPS origin");
  const inboxes = db.prepare(`SELECT i.inbox_seq, i.inbox_id, a.did FROM inboxes i
    LEFT JOIN actors a USING (account_id) WHERE i.inbox_seq <> 0 ORDER BY i.inbox_seq`).all();
  const rows = db.prepare("SELECT message_seq, tags, object, metadata FROM inbox_messages WHERE inbox_seq = ? ORDER BY message_seq");
  const destinations = new Set<string>();
  for (const inbox of inboxes) {
    if (typeof inbox.did !== "string") throw new Error(`Inbox ${inbox.inbox_id} has no enrolled actor`);
    const service = await publish(inbox.did);
    const endpoint = service?.type === "GraffitiInbox" && personalEndpoint(service.endpoint);
    if (!endpoint || endpoint.url !== `${origin}/i/${endpoint.id}` || destinations.has(endpoint.id)) {
      throw new Error(`Missing or conflicting owner-published personal inbox for ${inbox.did}`);
    }
    destinations.add(endpoint.id);
    await crypto.subtle.importKey("jwk", endpoint.key, { name: "ECDH", namedCurve: "P-256" }, false, []);
    if (inbox.inbox_id === endpoint.id) continue;
    if (personalEndpoint(`${origin}/i/${inbox.inbox_id}`)) throw new Error(`Unexpected key rotation for ${inbox.did}`);
    for (const row of rows.iterate(inbox.inbox_seq)) {
      const message: Message<{}> = {
        t: decode(row.tags as Uint8Array), o: JSON.parse(row.object as string), m: decode(row.metadata as Uint8Array),
      };
      // An interrupted import can have converted rows before the final service ID switch.
      if (addressedTo(endpoint, message)) continue;
      const sealed = await sealPersonalMessage(endpoint, message);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", encode({ inboxSeq: inbox.inbox_seq, ...sealed }).slice()));
      await emit(`UPDATE inbox_messages SET tags=${blob(encode(sealed.t))}, object=${quote(JSON.stringify(sealed.o))}, metadata=${blob(encode(sealed.m))}, hash=${blob(hash)} WHERE inbox_seq=${inbox.inbox_seq} AND message_seq=${row.message_seq};\n`);
    }
    await emit(`DELETE FROM inbox_message_tags WHERE inbox_seq=${inbox.inbox_seq};\n`);
    await emit(`UPDATE inboxes SET inbox_id=${quote(endpoint.id)} WHERE inbox_seq=${inbox.inbox_seq} AND inbox_id=${quote(inbox.inbox_id as string)};\n`);
  }
}
