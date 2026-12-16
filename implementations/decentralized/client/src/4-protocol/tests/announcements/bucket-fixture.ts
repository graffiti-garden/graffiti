import { vi } from "vitest";
import { GraffitiErrorTooLarge } from "@graffiti-garden/api";
import type { StorageBuckets } from "../../../1-services/index.js";
import { BucketDownloads } from "../../../1-services/src/buckets/downloads.js";

// Tests can exercise both reuse and eviction, regardless of the actual
// bucket adapter's cache capacity.
export const testCacheLimit = 64 * 1024;

// Stub the transport so the bucket can still answer a cacheable read.
export function mockBucketDownloads(buckets: StorageBuckets) {
  const download = vi.fn<StorageBuckets["get"]>();
  const values = new BucketDownloads(testCacheLimit);
  vi.spyOn(buckets, "get").mockImplementation((endpoint, key, options = {}) =>
    values.read(JSON.stringify([endpoint, key]), options, async () => {
      const bytes = await download(endpoint, key, options);
      if (options.maxBytes !== undefined && bytes.length > options.maxBytes)
        throw new GraffitiErrorTooLarge();
      return bytes;
    }),
  );
  return download;
}
