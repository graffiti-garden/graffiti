import { mockBucketDownloads } from "./bucket-fixture.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  type GraffitiObjectStream,
} from "@graffiti-garden/api";
import { compileGraffitiObjectSchema } from "@graffiti-garden/api/utilities";
import { Protocol as GraffitiDecentralized } from "../../index.js";
import type { InboxMessage } from "../../../1-services/index.js";
import { Inboxes as InboxTransport } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import { inboxStream, inboxPayload, testInboxes } from "./discovery-fixture.js";
import { mockCacheStorage } from "./cache/mock-cache-storage.js";

const actor = "did:web:recipient.test";
const author = "did:web:author.test";
const personal = "https://example.test/personal";
const shared = "https://example.test/shared";
const bucket = "https://example.test/bucket";
const channel = "personal-inbox-pins";

class PersonalPinGraffiti extends GraffitiDecentralized {
  readonly inboxes = testInboxes(this);

  constructor() {
    super({ defaultInboxEndpoints: [shared] });
  }
  get services() {
    return {
      inboxes: this.inboxes,
      sessions: this.sessions,
      dids: this.dids,
      buckets: this.buckets,
    };
  }

  async announcement(id: string, pinned = false) {
    const encoded = await this.prepareForStorage<{}>(
      { value: { id }, channels: [channel] },
      author,
    );
    const message: InboxMessage = {
      messageId: id,
      pinnedByMe: pinned,
      payload: inboxPayload(encoded.object, {
        key: id,
        size: encoded.recordBytes.byteLength,
      }),
    };
    return { object: encoded.object, message, bytes: encoded.recordBytes };
  }
}

function setup(
  graffiti: PersonalPinGraffiti,
  announcements: Awaited<ReturnType<PersonalPinGraffiti["announcement"]>>[],
  { owner = actor, endpoint = personal, token = "token" } = {},
) {
  const service = { token };
  vi.spyOn(graffiti.services.sessions, "resolveSession").mockReturnValue({
    actor: owner,
    personalInbox: { ...service, serviceEndpoint: endpoint },
    sharedInboxes: [{ ...service, serviceEndpoint: shared }],
    storageBucket: { ...service, serviceEndpoint: bucket },
  });
  vi.spyOn(graffiti.services.dids, "resolve").mockResolvedValue({
    id: author,
    service: [
      {
        id: "#graffitiStorageBucket",
        type: "GraffitiStorageBucket",
        serviceEndpoint: bucket,
      },
    ],
  });
  const read = mockBucketDownloads(graffiti.services.buckets).mockImplementation(
    async (_endpoint, key) => {
      const stored = announcements.find((item) => item.message.messageId === key);
      if (!stored) throw new GraffitiErrorNotFound("Missing object");
      return stored.bytes;
    },
  );

  const pin = vi.spyOn(graffiti.services.inboxes, "pin").mockResolvedValue();
  const query = graffiti.inboxes.query.mockImplementation((_endpoint, request) =>
    inboxStream(
      "cursor" in request ? [] : announcements.map((item) => item.message),
      "after-page",
    ),
  );
  return { read, pin, query };
}

async function collect(stream: GraffitiObjectStream<{}>) {
  const entries = [];
  while (true) {
    const next = await stream.next();
    if (next.done) return { entries, cursor: next.value.cursor };
    entries.push(next.value);
  }
}

describe("Personal inbox pins", () => {
  let now: number;
  beforeEach(() => {
    mockCacheStorage();
    now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("pins only validated personal messages and treats the pin flag only as a hint", async () => {
    const graffiti = new PersonalPinGraffiti();
    const fresh = await graffiti.announcement("fresh");
    const pinned = await graffiti.announcement("pinned", true);
    const forged = await graffiti.announcement("forged", true);
    forged.bytes[forged.bytes.length - 1] ^= 1;
    const missing = await graffiti.announcement("missing");
    const { read, pin } = setup(graffiti, [fresh, pinned, forged, missing]);
    read.mockImplementation(async (_endpoint, key) => {
      if (key === "missing") throw new GraffitiErrorNotFound("Deleted");
      return key === "fresh"
        ? fresh.bytes
        : key === "pinned"
          ? pinned.bytes
          : forged.bytes;
    });
    const result = await collect(graffiti.discover<{}>([channel], {}, { actor }));
    expect(result.entries).toHaveLength(4);
    expect(result.entries).toContainEqual({ object: fresh.object });
    expect(result.entries).toContainEqual({ object: pinned.object });
    // Even a pin hint cannot make forged content valid. Shared copies are never sponsored.
    expect(result.entries.filter((item) => item.error)).toHaveLength(2);
    expect(pin.mock.calls).toEqual([[personal, "fresh", "token"]]);
  });

  test("discovery pins both verified messages and returns only the schema match", async () => {
    const graffiti = new PersonalPinGraffiti();
    const kept = await graffiti.announcement("kept");
    const other = await graffiti.announcement("other");
    const { pin, query } = setup(graffiti, [kept, other]);
    const byValue = {
      properties: { value: { properties: { id: { const: "kept" } } } },
    };
    const result = await collect(
      graffiti.discover<{}>(
        [channel],
        {
          allOf: [
            { properties: { channels: { contains: { const: channel } } } },
            byValue,
          ],
        },
        { actor },
      ),
    );
    // Both inboxes can filter by value. Neither can see the reader's channels.
    for (const [, request] of query.mock.calls) {
      if ("cursor" in request) throw new Error("Expected an initial query");
      const matches = await compileGraffitiObjectSchema(request.schema);
      expect(matches({ ...kept.object, channels: [] })).toBe(true);
      expect(matches(other.object)).toBe(false);
    }
    expect(result.entries).toEqual([{ object: kept.object }]);
    expect(pin).toHaveBeenCalledTimes(2);
    expect(pin).toHaveBeenCalledWith(personal, "kept", "token");
    expect(pin).toHaveBeenCalledWith(personal, "other", "token");
  });

  test("a pinned schema false positive produces neither an object nor a tombstone", async () => {
    const graffiti = new PersonalPinGraffiti();
    const other = await graffiti.announcement("other");
    const { pin, query, read } = setup(graffiti, [other]);
    // The recipient's copy is in the personal inbox.
    query.mockImplementation((endpoint) =>
      inboxStream(endpoint === personal ? [other.message] : []),
    );
    const schema = {
      properties: { value: { properties: { id: { const: "wanted" } } } },
    } as const;
    const result = await collect(graffiti.discover([channel], schema, { actor }));
    expect(query).toHaveBeenCalledWith(personal, expect.objectContaining({ schema }), {
      token: "token",
      refresh: true,
    });
    expect(result.entries).toEqual([]);
    expect(pin).toHaveBeenCalledExactlyOnceWith(personal, "other", "token");

    const hint = { messageId: "deleted", payload: inboxPayload(other.object) };
    read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    query.mockImplementation(() => inboxStream([hint], "after-deletion"));
    const next = await collect(graffiti.continueDiscover<{}>(result.cursor, { actor }));
    expect(next.entries).toEqual([]);
    expect(graffiti.inboxes.unpin).toHaveBeenCalledWith(personal, "other", "token");
    expect(pin).toHaveBeenCalledOnce();
  });

  test.each([shared, personal])(
    "a duplicate cannot replace the original from %s when reconstructing a deletion",
    async (firstInbox) => {
      const graffiti = new PersonalPinGraffiti();
      const item = await graffiti.announcement("original");
      const { pin, query, read } = setup(graffiti, [item]);
      query.mockImplementation((endpoint) =>
        inboxStream(endpoint === firstInbox ? [item.message] : []),
      );
      const first = await collect(graffiti.discover([channel], {}, { actor }));
      expect(first.entries).toEqual([{ object: item.object }]);

      const duplicate = { ...item.message, messageId: "duplicate" };
      query.mockImplementation((endpoint) =>
        inboxStream(endpoint === firstInbox ? [] : [duplicate]),
      );
      const second = await collect(graffiti.continueDiscover(first.cursor, { actor }));
      expect(pin).toHaveBeenCalledExactlyOnceWith(
        personal,
        firstInbox === personal ? "original" : "duplicate",
        "token",
      );

      // Get sees the current query result, which may differ from the
      // message saved for a tombstone. Pin the personal copy it verified.
      pin.mockClear();
      await expect(
        graffiti.get(item.object.url, false, { actor }),
      ).rejects.toBeInstanceOf(GraffitiErrorSchemaMismatch);
      if (firstInbox === shared)
        expect(pin).toHaveBeenCalledExactlyOnceWith(personal, "duplicate", "token");
      else expect(pin).not.toHaveBeenCalled();

      // Only the first message is still available for the tombstone.
      graffiti.inboxes.getMessage.mockImplementation(async (endpoint, id) =>
        endpoint === firstInbox && id === item.message.messageId
          ? item.message
          : undefined,
      );
      const hint = { messageId: "deleted", payload: inboxPayload(item.object) };
      read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
      query.mockImplementation(() => inboxStream([hint]));
      const deleted = await collect(
        graffiti.continueDiscover(second.cursor, { actor }),
      );
      expect(deleted.entries).toEqual([{ object: item.object, tombstone: true }]);
      if (firstInbox === personal)
        expect(graffiti.inboxes.unpin).toHaveBeenCalledExactlyOnceWith(
          personal,
          "original",
          "token",
        );
      else expect(graffiti.inboxes.unpin).not.toHaveBeenCalled();
    },
  );

  test("get pins a verified message even when it reports a schema mismatch", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("mismatch");
    const { pin } = setup(graffiti, [item]);
    await expect(
      graffiti.get(item.object.url, false, { session: { actor }, refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorSchemaMismatch);
    expect(pin).toHaveBeenCalledExactlyOnceWith(personal, "mismatch", "token");
  });

  test("does not pin a valid announcement under an unrelated channel or URL", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("unrelated");
    const wanted = await graffiti.announcement("wanted");
    const { pin } = setup(graffiti, [item]);
    const result = await collect(graffiti.discover(["unattested"], {}, { actor }));
    expect(result.entries).toEqual([]);
    await expect(graffiti.get(wanted.object.url, {}, { actor })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(pin).not.toHaveBeenCalled();
  });

  test("size limits prevent pinning until a later read allows the object", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("skipped");
    const { pin, query } = setup(graffiti, [item]);
    // A lookup that only sees a shared copy has no personal message to pin.
    query.mockImplementation((endpoint) =>
      inboxStream(endpoint === personal ? [item.message] : []),
    );
    const options = { session: { actor }, maxSize: 1 };
    const skipped = await collect(graffiti.discover([channel], {}, options));
    expect(skipped.entries).toEqual([]);
    await expect(
      graffiti.get(item.object.url, {}, { ...options, refresh: true }),
    ).rejects.toThrow(GraffitiErrorNotFound);
    expect(pin).not.toHaveBeenCalled();

    // The cached message now fits, even though its value fails the local schema.
    await expect(
      graffiti.get(item.object.url, false, { actor }),
    ).rejects.toBeInstanceOf(GraffitiErrorSchemaMismatch);
    expect(pin).toHaveBeenCalledExactlyOnceWith(personal, "skipped", "token");
  });

  test("anonymous get, discover and continuation query without a token or pins", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("anonymous");
    const { pin, query } = setup(graffiti, [item]);
    await expect(graffiti.get(item.object.url, {})).resolves.toEqual({
      ...item.object,
      channels: [],
    });
    const first = await collect(graffiti.discover<{}>([channel], {}));
    expect(first.entries).toEqual([{ object: item.object }]);
    expect((await collect(graffiti.continueDiscover(first.cursor))).entries).toEqual(
      [],
    );
    expect(query.mock.calls).toEqual([
      [shared, { url: item.object.url, schema: {} }, { refresh: false }],
      [shared, { channels: [channel], schema: {} }, { refresh: true }],
      [shared, { cursor: "after-page" }, { refresh: true }],
    ]);
    expect(pin).not.toHaveBeenCalled();
  });

  test("a retention failure leaves the verified get result intact", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("get");
    const { pin } = setup(graffiti, [item]);
    pin.mockRestore();
    const remote = vi
      .spyOn(InboxTransport.prototype, "pin")
      .mockRejectedValue(new GraffitiErrorNotFound("Expired"));
    const visible = { ...item.object, channels: [] };
    await expect(graffiti.get(item.object.url, {}, { actor })).resolves.toEqual(
      visible,
    );
    await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
  });

  test("get still rejects when reading the object fails", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("get-read-failure");
    const { read, pin } = setup(graffiti, [item]);
    const failure = new TypeError("Storage offline");
    read.mockRejectedValue(failure);
    await expect(
      graffiti.get<{}>(item.object.url, {}, { session: { actor } }),
    ).rejects.toBe(failure);
    expect(pin).not.toHaveBeenCalled();
  });

  test("does not pin deletion hints", async () => {
    const graffiti = new PersonalPinGraffiti();
    const original = await graffiti.announcement("original");
    const { read, pin, query } = setup(graffiti, [original]);
    const initial = await collect(graffiti.discover<{}>([channel], {}, { actor }));
    expect(pin).toHaveBeenCalledOnce();
    pin.mockClear();
    const hint = {
      messageId: "deleted",
      pinnedByMe: false,
      payload: inboxPayload(original.object),
    };
    read.mockRejectedValue(new GraffitiErrorNotFound("Deleted"));
    query.mockImplementation(() => inboxStream([hint], "after-deletion"));
    const deleted = await collect(
      graffiti.continueDiscover<{}>(initial.cursor, { actor }),
    );
    expect(deleted.entries).toEqual([{ tombstone: true, object: original.object }]);
    // Deletion announcements remain unpinned for the retention policy to expire.
    expect(pin).not.toHaveBeenCalled();
  });

  test("a retention failure does not emit a discovery error or delay the cursor", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("retry");
    const { pin } = setup(graffiti, [item]);
    pin.mockRestore();
    const remote = vi
      .spyOn(InboxTransport.prototype, "pin")
      .mockRejectedValue(new GraffitiErrorNotFound("Expired"));
    const initial = await collect(graffiti.discover<{}>([channel], {}, { actor }));
    expect(initial.entries).toEqual([{ object: item.object }]);
    const { inboxCursors, pendingPostReads } = JSON.parse(initial.cursor);
    expect(inboxCursors[personal]).toBe("after-page");
    expect(pendingPostReads).toEqual({});
    expect(
      (await collect(graffiti.continueDiscover(initial.cursor, { actor }))).entries,
    ).toEqual([]);
    await vi.waitFor(() => expect(remote).toHaveBeenCalledOnce());
  });

  test("a failed read is not pinned until a later poll validates it", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("read-retry", true);
    const { read, pin } = setup(graffiti, [item]);
    read.mockRejectedValue(new TypeError("Read offline"));
    const initial = await collect(graffiti.discover<{}>([channel], {}, { actor }));
    expect(pin).not.toHaveBeenCalled();
    read.mockResolvedValue(item.bytes);
    now += 1000;
    expect(
      (await collect(graffiti.continueDiscover<{}>(initial.cursor, { actor }))).entries,
    ).toEqual([{ object: item.object }]);
    // The pin hint was deliberately not cached. Repeating a pin is safe.
    expect(pin.mock.calls).toEqual([[personal, item.message.messageId, "token"]]);
  });

  test("a slow personal pin does not block a shared inbox match", async () => {
    const graffiti = new PersonalPinGraffiti();
    const personalPost = await graffiti.announcement("personal");
    const sharedPost = await graffiti.announcement("shared");
    const { pin, query } = setup(graffiti, [personalPost, sharedPost]);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pin.mockImplementation(async () => {
      started.resolve();
      await release.promise;
    });
    query.mockImplementation(async function* (endpoint) {
      if (endpoint === personal) yield personalPost.message;
      else {
        await started.promise;
        yield sharedPost.message;
      }
      return { cursor: "done" };
    });

    const stream = graffiti.discover([channel], {}, { actor });
    try {
      const first = await stream.next();
      expect(first.value).toEqual({ object: sharedPost.object });
    } finally {
      release.resolve();
    }
    expect((await collect(stream)).entries).toEqual([{ object: personalPost.object }]);
  });

  test("early closure leaves prefetched messages unpinned", async () => {
    const graffiti = new PersonalPinGraffiti();
    const first = await graffiti.announcement("first");
    const second = await graffiti.announcement("second");
    const items = [first, second];
    const { pin, query } = setup(graffiti, items);
    query.mockImplementation((endpoint) =>
      inboxStream(endpoint === personal ? items.map(({ message }) => message) : []),
    );

    let deliveredUrl: string | undefined;
    for await (const result of graffiti.discover([channel], {}, { actor })) {
      if (!("object" in result)) throw result.error;
      deliveredUrl = result.object.url;
      break;
    }
    const delivered = items.find(({ object }) => object.url === deliveredUrl);
    expect(delivered).toBeDefined();
    expect(pin).toHaveBeenCalledExactlyOnceWith(
      personal,
      delivered?.message.messageId,
      "token",
    );
  });
});
