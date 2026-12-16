import { afterEach, expect, test, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorNotFound,
} from "@graffiti-garden/api";
import {
  ValidationGraffiti,
  channel,
  collectDiscovery,
  inboxPayload,
  inboxStream,
  serveMessages,
} from "./discovery-fixture.js";
import { mockBucketDownloads } from "./bucket-fixture.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("an overstated size in another announcement cannot suppress a deletion", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("first");
  serveMessages(graffiti, [message]);
  const reads = mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  const initial = await collectDiscovery(graffiti.discover([channel], {}));
  expect(initial.entries).toEqual([{ object }]);
  const replacement = {
    messageId: "second",
    payload: inboxPayload(object, { storageBucketKey: "second", size: 200_000 }),
  };
  graffiti.inboxes.query.mockReturnValueOnce(inboxStream([replacement, message]));
  expect(
    (await graffiti.get(object.url, {}, { refresh: true, maxSize: Infinity })).url,
  ).toBe(object.url);
  reads.mockClear().mockRejectedValue(new Error("Bucket no longer reachable"));
  vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
  graffiti.inboxes.query.mockReturnValueOnce(
    inboxStream([{ messageId: "hint", payload: inboxPayload(object) }]),
  );
  const changes = await collectDiscovery(graffiti.continueDiscover(initial.cursor));
  expect(changes.entries).toEqual([{ tombstone: true, object }]);
  expect(reads).not.toHaveBeenCalled();
});

test("an overstated length cannot establish a verified receipt", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, bytes } = await graffiti.announcement("first");
  const oversized = {
    messageId: "large",
    payload: inboxPayload(object, { storageBucketKey: "first", size: 200_000 }),
  };
  serveMessages(graffiti, [oversized]);
  mockBucketDownloads(graffiti.buckets).mockResolvedValue(bytes);
  await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
});

test("deleted bytes that are unavailable expire the cursor", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("first");
  serveMessages(graffiti, [message]);
  const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
  const { cursor } = await collectDiscovery(graffiti.discover([channel], {}));
  graffiti.inboxes.query.mockReturnValueOnce(
    inboxStream([{ messageId: "hint", payload: inboxPayload(object) }]),
  );
  vi.spyOn(graffiti.buckets, "has").mockResolvedValue(false);
  read.mockRejectedValue(new Error("The last copy was evicted"));
  await expect(
    collectDiscovery(graffiti.continueDiscover(cursor)),
  ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
});

test("a previously verified message still requires the right bytes on replay", async () => {
  const graffiti = new ValidationGraffiti();
  const { object, message, bytes } = await graffiti.announcement("original");
  serveMessages(graffiti, [message]);
  const read = vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);
  await expect(graffiti.get(object.url, {})).resolves.toMatchObject({
    url: object.url,
  });

  // A bucket can evict its download or replace the key with unrelated bytes.
  const changed = bytes.slice();
  changed[changed.length - 1] ^= 1;
  read.mockResolvedValue(changed);
  await expect(graffiti.get(object.url, {})).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
});
