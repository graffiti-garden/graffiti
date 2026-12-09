import { encode as dagCborEncode } from "@ipld/dag-cbor";
import { Inboxes } from "../index.js";
import { decentralizedTestUsers, useCloudflareTestEnvironment } from "../../../common/custom-cloudflare/tests/environment.js";

export function usePinFixture() {
  const environment = useCloudflareTestEnvironment();
  const [owner] = decentralizedTestUsers;
  const inboxes = new Inboxes();
  const message = () => ({
    t: [crypto.getRandomValues(new Uint8Array(32))],
    o: { url: `graffiti:${crypto.randomUUID()}`, actor: owner.actor, channels: [], value: {} },
    m: new Uint8Array(),
  });
  const send = (endpoint: string) => inboxes.send(endpoint, message());
  const update = (endpoint: string, operation: "pin" | "unpin", ids: string[], token?: string) => fetch(`${endpoint}/${operation}`, {
    method: "POST",
    headers: { "Content-Type": "application/cbor", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: dagCborEncode({ ids }).slice(),
  });
  const pins = async (id: string) => (await environment.database()).prepare(`
    SELECT p.account_id FROM inbox_message_pins p
    JOIN inbox_messages m ON m.message_seq = p.message_seq
    WHERE m.message_id = ? ORDER BY p.account_id
  `).bind(id).all<{ account_id: number }>();
  return { environment, message, send, update, pins };
}
