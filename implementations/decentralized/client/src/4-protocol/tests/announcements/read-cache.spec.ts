import { GraffitiDecentralized } from "../../index.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import { describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  type GraffitiObjectStream,
} from "@graffiti-garden/api";
import { mockCacheStorage } from "./cache/mock-cache-storage.js";
import { StorageBuckets } from "../../../1-services/src/buckets/custom-cloudflare/index.js";
import { Inboxes } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import { decentralizedSharedInbox } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";

// The test worker already records fetch calls. Ignore pins from earlier
// reads or writes that finish in the background.
function reads() {
  return vi.mocked(fetch).mock.calls
    .map(([input, init]) => ({ url: String(input), cache: init?.cache }))
    .filter(({ url }) => !url.endsWith("/pin") && !url.endsWith("/unpin"));
}

const queries = () => reads().filter(({ url }) => url.endsWith("/query"));

describe("Read caching", () => {
  const { sessions } = useProtocolTestEnvironment();

  test("a cached query with only a malformed announcement cannot hide a new post", async ({
    onTestFinished,
  }) => {
    const [author] = sessions;
    // Only the writer has a local copy before delivery.
    const reader = createGraffiti();
    mockCacheStorage();
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const writer = new GraffitiDecentralized({
      defaultInboxEndpoints: [decentralizedSharedInbox],
      gracePeriod: 60_000,
    });
    const object = await writer.post(
      { value: { text: "new" }, channels: [crypto.randomUUID()] },
      author,
    );
    await new Inboxes().send(decentralizedSharedInbox, object, Uint8Array.of(255));
    await expect(reader.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);

    await writer.flush(object.url, author);
    const visible = { ...object, channels: [] };
    expect(await reader.get(object, {})).toEqual(visible);
    const query = vi.spyOn(Inboxes.prototype, "query");
    try {
      expect(await reader.get(object, {})).toEqual(visible);
      expect(query).not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
    }
    await writer.delete(object, author);
    await writer.flush(object.url, author);
  });

  test("explicit refresh notices deletion after its shared announcement was lost", async () => {
    const writer = createGraffiti();
    const reader = createGraffiti();
    const session = sessions[0];
    const posted = await writer.post(
      { value: {}, channels: [crypto.randomUUID()] },
      session,
    );
    const cached = await reader.get<{}>(posted, {});

    const originalSend = Inboxes.prototype.send;
    const send = vi.spyOn(Inboxes.prototype, "send").mockImplementation(async function (
      this: Inboxes,
      endpoint,
      index,
      message,
    ) {
      if (endpoint === decentralizedSharedInbox)
        throw new TypeError("Deletion announcement offline");
      return originalSend.call(this, endpoint, index, message);
    });
    try {
      // Storage is deleted. Only the author's own inbox receives the hint;
      // an anonymous reader uses the shared inbox and never learns of it.
      await writer.delete(posted, session);
    } finally {
      send.mockRestore();
    }

    // Ordinary reads can use the old copy. Refresh must observe the same
    // storage 404 as a new reader, even without a deletion hint in the inbox.
    expect(await reader.get<{}>(posted, {})).toEqual(cached);
    await expect(createGraffiti().get<{}>(posted, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    await expect(reader.get<{}>(posted, {}, { refresh: true })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    // Once observed, deletion also invalidates ordinary cached reads.
    await expect(reader.get<{}>(posted, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("reports a failed storage refresh without losing the cached object", async () => {
    const writer = createGraffiti();
    const reader = createGraffiti();
    const session = sessions[0];
    const posted = await writer.post<{}>({ value: {}, channels: [] }, session);
    const cached = await reader.get<{}>(posted, {});
    const failure = new TypeError("Storage offline");
    const originalFetch = globalThis.fetch;
    const read = vi.fn(async () => {
      throw failure;
    });
    globalThis.fetch = (input, init) =>
      String(input).includes("/value/") ? read() : originalFetch(input, init);
    try {
      // A failed refresh must surface the error, not silently return stale
      // data or record a deletion. Ordinary cached reads remain available.
      await expect(reader.get<{}>(posted, {}, { refresh: true })).rejects.toBe(failure);
      read.mockClear();
      expect(await reader.get<{}>(posted, {})).toEqual(cached);
      expect(read).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(await reader.get<{}>(posted, {}, { refresh: true })).toEqual(cached);
    await writer.delete(posted, session);
  });

  test("reuses object reads, preserves schema checks, and copies cached values", async () => {
    const graffiti = createGraffiti();
    const session = sessions[0];
    const posted = await graffiti.post({ value: { n: 1 }, channels: [] }, session);
    await graffiti.get(posted, {}, { session });
    vi.mocked(fetch).mockClear();
    const cached = await graffiti.get(posted, {}, { session });
    cached.value.n = 99;
    expect((await graffiti.get(posted, {}, { session })).value).toEqual({
      n: 1,
    });
    await expect(
      graffiti.get(
        posted,
        { properties: { value: { properties: { n: { const: 2 } } } } },
        { session },
      ),
    ).rejects.toBeInstanceOf(GraffitiErrorSchemaMismatch);
    expect(reads()).toHaveLength(0);
    await graffiti.get(posted, {}, { session, refresh: true });
    // Refresh queries the inbox and revalidates storage through HTTP too.
    expect(queries().length).toBeGreaterThan(0);
    expect(reads().filter((call) => call.url.includes("/value/"))).toEqual([
      { url: expect.stringMatching(/\/value\/[^?]+$/), cache: "no-cache" },
    ]);
    await graffiti.delete(posted, session);
    await expect(graffiti.get(posted, {}, { session })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("does not retain a negative lookup containing old deleted messages", async () => {
    const writer = createGraffiti();
    const reader = createGraffiti();
    const session = sessions[0];
    const posted = await writer.post({ value: {}, channels: [] }, session);
    await writer.delete(posted, session);
    await expect(reader.get(posted, {}, { session })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    vi.mocked(fetch).mockClear();
    await expect(reader.get(posted, {}, { session })).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(queries().length).toBeGreaterThan(0);
  });

  test.each([false, true])(
    "a read started before deletion cannot revive the object in another instance (known key: %s)",
    async (known) => {
      mockCacheStorage();
      const writer = createGraffiti();
      const reader = createGraffiti();
      const session = sessions[0];
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = StorageBuckets.prototype.get;
      let read: ReturnType<typeof vi.spyOn> | undefined;
      let fetched = false;
      try {
        const posted = await writer.post<{}>({ value: {}, channels: [] }, session);
        await writer.flush(posted.url, session);
        if (known) await writer.get<{}>(posted, {}, { session });
        // An anonymous reader starts validating the shared copy. The author
        // may only learn the key while looking up the object for deletion.
        read = vi
          .spyOn(StorageBuckets.prototype, "get")
          .mockImplementation(async function (this: StorageBuckets, ...args) {
            const bytes = await original.apply(this, args);
            if (!fetched) {
              fetched = true;
              await blocked;
            }
            return bytes;
          });
        const pending = reader
          .get<{}>(posted, {})
          .catch((error) => expect(error).toBeInstanceOf(GraffitiErrorNotFound));
        await vi.waitFor(() => expect(fetched).toBe(true));
        await writer.delete(posted, session);
        await writer.flush(posted.url, session);
        release();
        await pending;
        read.mockClear();
        await expect(reader.get<{}>(posted, {})).rejects.toBeInstanceOf(
          GraffitiErrorNotFound,
        );
        // The anonymous reader never finished verifying the message. Any
        // later attempt has to check the bucket again, even with cached bytes.
        for (const [, , options] of read.mock.calls)
          expect(options?.refresh).not.toBe(false);
      } finally {
        release();
        read?.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  test("persists media descriptors across instances without sharing private access", async () => {
    const caches = mockCacheStorage();
    try {
      const [owner, other] = sessions;
      const writer = createGraffiti();
      const url = await writer.postMedia(
        { data: new Blob(["private"], { type: "text/plain" }), allowed: [] },
        owner,
      );
      await writer.getMedia(url, {}, { session: owner });
      // A URL query can recover the message from the provider.
      caches.keepOnly("object-storage-keys", "reader-announcements");
      // Losing the download cache forces a fetch of both the descriptor and file.
      vi.mocked(fetch).mockClear();
      const reader = createGraffiti();
      expect(
        await (await reader.getMedia(url, {}, { session: owner })).data.text(),
      ).toBe("private");
      expect(queries()).toHaveLength(1);
      expect(reads().filter((call) => call.url.includes("/value/"))).toEqual([
        { url: expect.stringMatching(/\/value\/[^?]+$/), cache: "default" },
        { url: expect.stringMatching(/\/value\/[^?]+$/), cache: "default" },
      ]);
      await expect(reader.getMedia(url, {}, { session: other })).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      await expect(reader.getMedia(url, {})).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      await writer.deleteMedia(url, owner);
      await expect(reader.getMedia(url, {}, { session: owner })).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("reuses saved discovery and continuation without querying inboxes", async () => {
    const writer = createGraffiti();
    const reader = createGraffiti();
    const session = sessions[0];
    const channels = [crypto.randomUUID()];
    const first = await writer.post({ value: { n: 1 }, channels }, session);
    // A cache miss still fetches with refresh:false.
    const initial = await collect(
      reader.discover(channels, {}, { session, refresh: false }),
    );
    expect(initial.objects.map((o) => o.url)).toContain(first.url);
    await writer.post({ value: { n: 2 }, channels }, session);
    await writer.delete(first, session);

    vi.mocked(fetch).mockClear();
    const saved = await collect(
      reader.discover(channels, {}, { session, refresh: false }),
    );
    expect(saved.objects.map((o) => o.url)).toEqual([first.url]);
    expect(queries()).toHaveLength(0);
    const unchanged = await collect(
      reader.continueDiscover(saved.cursor, { session, refresh: false }),
    );
    expect(unchanged.objects).toEqual([]);
    expect(unchanged.deleted).toEqual([]);
    expect(queries()).toHaveLength(0);
    await collect(reader.continueDiscover(unchanged.cursor, { session }));
    expect(queries().length).toBeGreaterThan(0);
  });

  test("a completed empty discovery is reusable, and default discovery refreshes it", async () => {
    const writer = createGraffiti();
    const reader = createGraffiti();
    const session = sessions[0];
    const channels = [crypto.randomUUID()];
    expect((await collect(reader.discover(channels, {}, { session }))).objects).toEqual(
      [],
    );
    const posted = await writer.post({ value: {}, channels }, session);
    vi.mocked(fetch).mockClear();
    expect(
      (await collect(reader.discover(channels, {}, { session, refresh: false })))
        .objects,
    ).toEqual([]);
    expect(queries()).toEqual([]);
    expect(
      (await collect(reader.discover(channels, {}, { session }))).objects.map(
        (o) => o.url,
      ),
    ).toContain(posted.url);
    expect(queries().length).toBeGreaterThan(0);
  });

  test("replaying a cached inbox after deletion must not restore cached bytes", async () => {
    const writer = createGraffiti();
    const reader = createGraffiti();
    const session = sessions[0];
    const channels = [crypto.randomUUID()];
    const posted = await writer.post<{}>({ value: {}, channels }, session);
    const discover = () =>
      collect(reader.discover<{}>(channels, {}, { session, refresh: false }));
    expect((await discover()).objects).toEqual([posted]);

    await writer.delete(posted, session);
    await expect(
      reader.get(posted, {}, { session, refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    // The channel query still contains the original announcement.
    expect((await discover()).objects).toEqual([]);
  });
});

async function collect(stream: GraffitiObjectStream<{}>) {
  const objects = new Map<string, import("@graffiti-garden/api").GraffitiObject<{}>>();
  const deleted: string[] = [];
  while (true) {
    const result = await stream.next();
    if (result.done)
      return {
        objects: [...objects.values()],
        deleted,
        cursor: result.value.cursor,
      };
    if (result.value.error) throw result.value.error;
    if (result.value.tombstone) {
      objects.delete(result.value.object.url);
      deleted.push(result.value.object.url);
    } else objects.set(result.value.object.url, result.value.object);
  }
}
