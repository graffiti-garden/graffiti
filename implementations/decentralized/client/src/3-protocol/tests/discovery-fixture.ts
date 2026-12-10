import type { GraffitiObjectBase, GraffitiObjectStream } from "@graffiti-garden/api";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { vi } from "vitest";
import { compactInboxMessage, type IndexedInboxMessage } from "../../1-services/src/inboxes/custom-cloudflare/tests/inbox-page.js";
import { GraffitiDecentralized } from "../src/graffiti.js";
import { referencePayload } from "../src/inbox-reference.js";
import { RECORD_KIND_KEY, type RecordKind } from "../src/object-encoding.js";

export const inboxEndpoint = "https://example.test/inbox";
export const channel = "discovery-errors";
export const bucketEndpoint = "https://example.test/bucket";
export const actor = "did:web:example.test";
export function inboxPayload(object: GraffitiObjectBase, metadata: object) {
  return referencePayload(object, dagCborEncode(metadata));
}

class CursorGraffiti extends GraffitiDecentralized {
  get inboxService() { return this.inboxes.personal(inboxEndpoint); }
  get history() { return this.inboxHistory; }
}

export class ValidationGraffiti extends CursorGraffiti {
  constructor(defaultInboxEndpoints = [inboxEndpoint]) { super({ defaultInboxEndpoints }); }
  get services() {
    return { buckets: this.storageBucket(bucketEndpoint), dids: this.dids, sessions: this.sessions, verification: this.verification };
  }
  async announcement(id: string, kind?: RecordKind, channels = [channel]) {
    const encoded = await this.objectEncoding.encode<{}>({ value: { text: id }, channels }, actor, kind);
    const message: IndexedInboxMessage = {
      messageId: id,
      body: { object: encoded.object, tags: encoded.tags, payload: inboxPayload(encoded.object, {
        k: id, ...(kind === undefined ? {} : { [RECORD_KIND_KEY]: kind }),
      }) },
    };
    return { message, bytes: encoded.objectBytes };
  }
}

export function inboxPage(messages: IndexedInboxMessage[]) {
  return new Response(new Uint8Array(dagCborEncode({
    results: messages.map(compactInboxMessage), cursor: "after-messages", hasMore: false,
  })));
}

export function serveMessages(graffiti: ValidationGraffiti, messages: IndexedInboxMessage[]) {
  vi.spyOn(graffiti.services.dids, "resolve").mockResolvedValue({
    id: actor,
    service: [{ id: "#graffitiStorageBucket", type: "GraffitiStorageBucket", serviceEndpoint: bucketEndpoint }],
  });
  // Use the real transport and protocol stores so retries advance inbox history.
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url !== `${inboxEndpoint}/query`) throw new Error(`Unexpected fetch: ${url}`);
    const body = dagCborDecode(new Uint8Array(await new Response(init?.body).arrayBuffer()));
    return inboxPage(body && typeof body === "object" && "cursor" in body ? [] : messages);
  }));
}

export function mockSession(graffiti: ValidationGraffiti) {
  vi.spyOn(graffiti.inboxService, "pin").mockResolvedValue();
  const service = { token: "session-token", authorizationEndpoint: "https://example.test/auth" };
  vi.spyOn(graffiti.services.sessions, "resolveSession").mockReturnValue({
    actor, tokens: [], servicesByAuthorization: [],
    personalInbox: { ...service, serviceEndpoint: inboxEndpoint },
    storageBucket: { ...service, serviceEndpoint: bucketEndpoint },
    sharedInboxes: [],
  });
  return vi.spyOn(graffiti.services.sessions, "forget").mockImplementation(() => {});
}

export async function collectDiscovery(stream: GraffitiObjectStream<{}>) {
  const entries = [];
  while (true) {
    const next = await stream.next();
    if (next.done) return { entries, cursor: next.value.cursor };
    entries.push(next.value);
  }
}
