import type { SharedInbox } from "../../1-services/index.js";
import { ChannelAttestations } from "../../2-primitives/src/index.js";
import { GraffitiDecentralized as Protocol } from "../src/graffiti.js";
import { encode } from "@ipld/dag-cbor";
import { afterEach, expect, test, vi } from "vitest";
import { mockCacheStorage } from "./discovery/mock-cache-storage.js";
import { ValidationGraffiti, actor, bucketEndpoint, channel, collectDiscovery, inboxEndpoint, inboxPayload, serveMessages, inboxPage } from "./discovery-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

class ReferenceReader extends Protocol {
  makeObject() {
    return this.objectEncoding.encode<{}>({ value: { text: "key" }, channels: [channel] }, actor);
  }
  get didService() { return this.dids; }
  get bucket() { return this.storageBucket(bucketEndpoint); }
}

async function referenceOnlyInbox(size?: number) {
  const query = vi.fn<SharedInbox["query"]>();
  const inbox: SharedInbox = {
    query, send: vi.fn(), pin: vi.fn(), unpin: vi.fn(), getAuthorizationEndpoint: vi.fn(),
  };
  const graffiti = new ReferenceReader({ defaultInboxEndpoints: [inboxEndpoint] }, {
    shared: () => inbox,
    personal: () => { throw new Error("Unexpected personal inbox access"); },
  });
  const { object, objectBytes: bytes } = await graffiti.makeObject();
  const reference = {
    messageId: "key",
    payload: encode({ objectUrl: object.url, metadata: encode({ k: "key" }), size: size ?? bytes.byteLength }),
  };
  query.mockImplementation(async (_, request) => ({
    results: "cursor" in request ? [] : [reference], cursor: "next", hasMore: false,
  }));
  vi.spyOn(graffiti.didService, "resolve").mockResolvedValue({
    id: actor, service: [{ id: "#graffitiStorageBucket", type: "GraffitiStorageBucket", serviceEndpoint: bucketEndpoint }],
  });
  const read = vi.spyOn(graffiti.bucket, "get").mockResolvedValue(bytes);
  return { graffiti, object, bytes, read };
}

test("uses the payload URL and verified bucket value even when the inbox indexes a different object", async () => {
  const caches = mockCacheStorage();
  const graffiti = new ValidationGraffiti();
  const { message, bytes } = await graffiti.announcement("original");
  const stale = structuredClone(message);
  stale.body.object.url = "https://example.test/other";
  stale.body.object.value = { text: "stale" };
  const second = { ...stale, messageId: "second-announcement" };
  serveMessages(graffiti, [stale, second]);
  const read = vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(bytes);
  const schema = { properties: { value: { properties: { text: { const: "original" } } } } } as const;
  const discover = () => collectDiscovery(graffiti.discover<{}>([channel], schema));
  expect((await discover()).entries).toEqual([{ object: message.body.object }]);
  expect(caches("verified-values").entries.size).toBe(1);
  read.mockClear();

  // A change to the discarded index value does not invalidate the cached reference.
  stale.body.object.value = { text: "another stale value" };
  vi.mocked(fetch).mockResolvedValueOnce(inboxPage([stale]));
  expect((await discover()).entries).toEqual([{ object: message.body.object }]);
  await expect(graffiti.get<{}>(message.body.object.url, {})).resolves.toEqual(message.body.object);
  expect(read).not.toHaveBeenCalled();
});

test("discovers an object from its URL and bounded storage reference alone", async () => {
  const { graffiti, object, bytes, read } = await referenceOnlyInbox();
  const { entries } = await collectDiscovery(graffiti.discover<{}>([channel], {}));
  expect(entries).toEqual([{ object }]);
  expect(read).toHaveBeenCalledWith(bucketEndpoint, "key", { maxBytes: bytes.byteLength });
  expect((await graffiti.get<{}>(object.url, {})).value).toEqual(object.value);
  expect(read).toHaveBeenCalledTimes(1);

  // Even if the inbox returns an unrelated reference, the verified value
  // must satisfy the query, including on a cache hit.
  const schema = { properties: { value: { required: ["missing"] } } } as const;
  const mismatch = await collectDiscovery(graffiti.discover<{}>([channel], schema));
  expect(mismatch.entries).toEqual([{ error: expect.any(Error), origin: inboxEndpoint }]);
  expect(read).toHaveBeenCalledTimes(1);
});

test("accepts channel matches in a different order with duplicates removed", async () => {
  const graffiti = new ValidationGraffiti();
  const attested = ["alpha", "beta"];
  const { message, bytes } = await graffiti.announcement("key", undefined, attested);
  const claimed = { ...message.body.object, channels: ["beta", "alpha", "beta"] };
  message.body.payload = inboxPayload(claimed, { k: "key" });
  serveMessages(graffiti, [message]);
  vi.spyOn(graffiti.services.buckets, "get").mockResolvedValue(bytes);
  vi.spyOn(ChannelAttestations.prototype, "match").mockImplementation(async (_mask, _actor, candidates) =>
    attested.filter(channel => candidates.includes(channel)));

  const { entries } = await collectDiscovery(graffiti.discover(["beta", "absent", "alpha"], {}));
  expect(entries).toEqual([{ object: { ...claimed, channels: ["beta", "alpha"] } }]);
});

test("rejects a bucket response larger than the size in the reference", async () => {
  const { graffiti, read } = await referenceOnlyInbox(1);
  const { entries } = await collectDiscovery(graffiti.discover<{}>([channel], {}));
  expect(read).toHaveBeenCalledWith(bucketEndpoint, "key", { maxBytes: 1 });
  expect(entries).toEqual([{ error: expect.objectContaining({ cause: expect.objectContaining({ name: "GraffitiErrorTooLarge" }) }), origin: inboxEndpoint }]);
});

test("checks requested channels against the bucket on first discovery and on cache hits", async () => {
  mockCacheStorage();
  const { graffiti, object, read } = await referenceOnlyInbox();
  // This inbox returns the same reference for every query, with no routing tags or channel names.
  const discover = async (channels: string[]) => (await collectDiscovery(graffiti.discover<{}>(channels, {}))).entries;
  const wrongChannel = [{ error: expect.objectContaining({ message: "Inbox returned object without matching channels" }), origin: inboxEndpoint }];
  expect(await discover(["unrelated"])).toEqual(wrongChannel);
  expect(await discover(["unrelated", channel])).toEqual([{ object }]);
  expect(await discover(["unrelated"])).toEqual(wrongChannel);
  expect(read).toHaveBeenCalledTimes(1);
});
