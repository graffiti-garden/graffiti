import { mockBucketDownloads } from "./bucket-fixture.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorNotFound,
  type GraffitiObjectBase,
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
  readPersonalInbox() {
    const inbox = { serviceEndpoint: personal, token: "token", personalActor: actor };
    const query = {
      target: { channels: [channel], schema: {} },
      recipient: actor,
      select: (object: GraffitiObjectBase) => object,
    };
    return this.readInbox(query, inbox);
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
        storageBucketKey: id,
        size: encoded.objectBytes.byteLength,
      }),
    };
    return { object: encoded.object, message, bytes: encoded.objectBytes };
  }
}

function setup(
  graffiti: PersonalPinGraffiti,
  announcements: Awaited<ReturnType<PersonalPinGraffiti["announcement"]>>[],
  { owner = actor, endpoint = personal, token = "token" } = {},
) {
  const service = {
    token,
    authorizationEndpoint: "https://example.test/auth",
  };
  vi.spyOn(graffiti.services.sessions, "resolveSession").mockReturnValue({
    actor: owner,
    tokens: [],
    servicesByAuthorization: [],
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

  test("pins only candidates matching the recipient's visible channel schema", async () => {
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
    expect(pin.mock.calls).toEqual([[personal, "kept", "token"]]);
  });

  test("a schema false positive is neither delivered nor pinned", async () => {
    const graffiti = new PersonalPinGraffiti();
    const other = await graffiti.announcement("other");
    const { pin, query } = setup(graffiti, [other]);
    const schema = {
      properties: { value: { properties: { id: { const: "wanted" } } } },
    } as const;
    const result = await collect(graffiti.discover([channel], schema, { actor }));
    expect(query).toHaveBeenCalledWith(personal, expect.objectContaining({ schema }), {
      token: "token",
      refresh: true,
    });
    expect(result.entries).toEqual([]);
    expect(pin).not.toHaveBeenCalled();
  });

  test("does not pin objects rejected by size or by a URL lookup schema", async () => {
    const graffiti = new PersonalPinGraffiti();
    const item = await graffiti.announcement("skipped");
    const { pin } = setup(graffiti, [item]);
    const options = { session: { actor }, maxSize: 1 };
    const skipped = await collect(graffiti.discover([channel], {}, options));
    expect(skipped.entries).toEqual([]);
    await expect(
      graffiti.get(item.object.url, {}, { ...options, refresh: true }),
    ).rejects.toThrow(GraffitiErrorNotFound);
    await expect(
      graffiti.get(item.object.url, false, { session: { actor }, refresh: true }),
    ).rejects.toThrow("does not match");
    expect(pin).not.toHaveBeenCalled();
    // A later successful cache hit still sponsors the message.
    await graffiti.get(item.object.url, {}, { actor });
    expect(pin).toHaveBeenCalledOnce();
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
      [shared, { url: item.object.url, schema: {} }, { refresh: true }],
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
    const { cursors, pending } = JSON.parse(initial.cursor);
    expect(cursors[personal]).toBe("after-page");
    expect(pending).toEqual({});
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

  test("early closure sponsors only the personal messages actually delivered", async () => {
    const graffiti = new PersonalPinGraffiti();
    const first = await graffiti.announcement("first");
    const second = await graffiti.announcement("second");
    const { pin } = setup(graffiti, [first, second]);
    const stream = graffiti.readPersonalInbox();
    const delivered = await stream.next();
    await stream.return();
    if (delivered.done || !("object" in delivered.value))
      throw new Error("Expected an object");
    const { messageId } = delivered.value.message;
    expect(pin).toHaveBeenCalledExactlyOnceWith(personal, messageId, "token");
  });
});
