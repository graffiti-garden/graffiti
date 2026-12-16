import type { GraffitiObjectBase, GraffitiObjectStream } from "@graffiti-garden/api";
import { vi } from "vitest";
import type { InboxMessage } from "../../../1-services/index.js";
import { Protocol as GraffitiDecentralized } from "../../index.js";
import { encodingMethods, primitiveMethods } from "../../src/methods.js";
import { PersonalChannelMasks } from "../../../2-primitives/src/index.js";
import type { InboxPayload, RecordKind } from "../../../3-encodings/index.js";
import { InboxPayloadEncoder, StringEncoder } from "../../../3-encodings/src/index.js";

export async function personalChannel(recipient: string, name: string) {
  const mask = await new PersonalChannelMasks().mask(
    primitiveMethods.personalChannelMask,
    recipient,
    name,
  );
  return new StringEncoder().encode(encodingMethods.string, mask);
}

export const inboxEndpoint = "https://example.test/inbox";
export const channel = "discovery-errors";
export const bucketEndpoint = "https://example.test/bucket";
export const actor = "did:web:example.test";
export const inboxPayloads = new InboxPayloadEncoder();

export function inboxPayload(
  object: GraffitiObjectBase,
  record?: InboxPayload["record"],
) {
  return inboxPayloads.encode(encodingMethods.inboxPayload, {
    objectUrl: object.url,
    record: record && { channels: object.channels, ...record },
  });
}

/** Stub one inbox service per client. Each call identifies its destination by endpoint. */
export function testInboxes(protocol: GraffitiDecentralized) {
  const { inboxes } = protocol;
  vi.spyOn(inboxes, "query");
  vi.spyOn(inboxes, "pin").mockResolvedValue();
  vi.spyOn(inboxes, "unpin").mockResolvedValue();
  return vi.mocked(inboxes);
}

export class ValidationGraffiti extends GraffitiDecentralized {
  readonly inboxes = testInboxes(this);

  constructor(defaultInboxEndpoints = [inboxEndpoint]) {
    super({ defaultInboxEndpoints });
  }
  get inboxService() {
    return this.inboxes;
  }
  get services() {
    return {
      buckets: this.buckets,
      dids: this.dids,
      sessions: this.sessions,
    };
  }
  async announcement(id: string, kind?: RecordKind, channels = [channel]) {
    const encoded = await this.prepareForStorage<{}>(
      { value: { text: id }, channels },
      actor,
      kind,
    );
    const message: InboxMessage = {
      messageId: id,
      pinnedByMe: false,
      payload: inboxPayload(encoded.object, {
        storageBucketKey: id,
        kind,
        size: encoded.objectBytes.byteLength,
      }),
    };
    return { object: encoded.object, message, bytes: encoded.objectBytes };
  }
}

export async function* inboxStream(
  results: InboxMessage[],
  cursor = "after-messages",
): AsyncGenerator<InboxMessage, { cursor: string }> {
  yield* results;
  return { cursor };
}

export function serveMessages(graffiti: ValidationGraffiti, messages: InboxMessage[]) {
  vi.spyOn(graffiti.services.dids, "resolve").mockResolvedValue({
    id: actor,
    service: [
      {
        id: "#graffitiStorageBucket",
        type: "GraffitiStorageBucket",
        serviceEndpoint: bucketEndpoint,
      },
    ],
  });
  // The service owns the cursor. No further messages arrive unless the test supplies them.
  graffiti.inboxes.query.mockImplementation((_endpoint, request) =>
    inboxStream("cursor" in request ? [] : messages),
  );
}

export function mockSession(graffiti: ValidationGraffiti) {
  vi.spyOn(graffiti.inboxService, "pin").mockResolvedValue();
  const service = {
    token: "session-token",
    authorizationEndpoint: "https://example.test/auth",
  };
  vi.spyOn(graffiti.services.sessions, "resolveSession").mockReturnValue({
    actor,
    tokens: [],
    servicesByAuthorization: [],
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
