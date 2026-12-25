import type { GraffitiObjectBase, GraffitiObjectStream } from "@graffiti-garden/api";
import { vi } from "vitest";
import { mockBucketDownloads } from "./bucket-fixture.js";
import { createCache } from "../../../0-shared/cache.js";
import { discoveryCacheName } from "../../src/announcements/cache-version.js";
import type { InboxMessage, Inboxes } from "../../../1-services/index.js";
import { Protocol as GraffitiDecentralized } from "../../index.js";
import { encodingMethods, primitiveMethods } from "../../src/methods.js";
import { PersonalChannelMasks } from "../../../2-primitives/src/index.js";
import type {
  InboxPayload,
  RecordKind,
  StorageReference,
} from "../../../3-encodings/index.js";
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
  storageReference?: StorageReference,
  fields?: Pick<InboxPayload, "kind" | "allowed">,
) {
  const objectUrl = object.url;
  return inboxPayloads.encode(
    encodingMethods.inboxPayload,
    storageReference
      ? { objectUrl, storageReference, channels: object.channels, ...fields }
      : { objectUrl },
  );
}

/** Stub one inbox service per client. Each call identifies its destination by endpoint. */
export function testInboxes(protocol: GraffitiDecentralized) {
  const { inboxes } = protocol;
  // Test queries supply scripted pages. Remember the messages they actually
  // delivered so retries and tombstones can look them up by ID after a reload.
  const bodies = createCache<InboxMessage>(discoveryCacheName("test-messages"));
  const key = (endpoint: string, id: string, token?: string) =>
    JSON.stringify([endpoint, token, id]);
  vi.spyOn(inboxes, "getMessage").mockImplementation(async (endpoint, id, options) =>
    (await bodies).get(key(endpoint, id, options?.token)),
  );
  const query = vi.fn<Inboxes["query"]>();
  async function* remember(...args: Parameters<Inboxes["query"]>) {
    const [endpoint, , options] = args;
    const stream = query(...args);
    const store = await bodies;
    try {
      while (true) {
        const next = await stream.next();
        if (next.done) return next.value;
        const { messageId, payload } = next.value;
        const name = key(endpoint, messageId, options?.token);
        if (!(await store.has(name))) await store.set(name, { messageId, payload });
        yield next.value;
      }
    } finally {
      await stream.return({ cursor: "" });
    }
  }
  inboxes.query = new Proxy(query, {
    apply: (_, __, args: Parameters<Inboxes["query"]>) => remember(...args),
  });
  vi.spyOn(inboxes, "pin").mockResolvedValue();
  vi.spyOn(inboxes, "unpin").mockResolvedValue();
  return vi.mocked(inboxes);
}

export class ValidationGraffiti extends GraffitiDecentralized {
  readonly inboxes = testInboxes(this);

  constructor(defaultInboxEndpoints = [inboxEndpoint]) {
    super({ defaultInboxEndpoints });
  }

  /** Send these messages on the next query, then resume the default inbox. */
  nextPage(messages: InboxMessage[], cursor?: string) {
    this.inboxes.query.mockReturnValueOnce(inboxStream(messages, cursor));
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
      payload: inboxPayload(
        encoded.object,
        { key: id, size: encoded.recordBytes.byteLength },
        { kind },
      ),
    };
    return { object: encoded.object, message, bytes: encoded.recordBytes };
  }
}

/** A single announcement backed by an available, cacheable bucket record. */
export async function publishedPost(key: string) {
  const graffiti = new ValidationGraffiti();
  const post = await graffiti.announcement(key);
  serveMessages(graffiti, [post.message]);
  const read = mockBucketDownloads(graffiti.buckets).mockResolvedValue(post.bytes);
  return { graffiti, ...post, read };
}

export async function* inboxStream(
  results: InboxMessage[],
  cursor = "after-messages",
): AsyncGenerator<InboxMessage, { cursor: string }> {
  yield* results;
  return { cursor };
}

export function serveMessages(graffiti: ValidationGraffiti, messages: InboxMessage[]) {
  vi.spyOn(graffiti.dids, "resolve").mockResolvedValue({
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

export function mockSession(graffiti: ValidationGraffiti, shared: string[] = []) {
  const service = { token: "session-token" };
  vi.spyOn(graffiti.sessions, "resolveSession").mockReturnValue({
    actor,
    personalInbox: { ...service, serviceEndpoint: inboxEndpoint },
    storageBucket: { ...service, serviceEndpoint: bucketEndpoint },
    sharedInboxes: shared.map((serviceEndpoint) => ({ ...service, serviceEndpoint })),
  });
  return vi.spyOn(graffiti.sessions, "forget").mockImplementation(() => {});
}

export async function collectDiscovery(stream: GraffitiObjectStream<{}>) {
  const entries = [];
  while (true) {
    const next = await stream.next();
    if (next.done) return { entries, cursor: next.value.cursor };
    entries.push(next.value);
  }
}

export async function finishDiscovery(stream: GraffitiObjectStream<{}>) {
  return (await collectDiscovery(stream)).cursor;
}
