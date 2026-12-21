import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { beforeAll, describe, expect, it } from "vitest";
import { GraffitiErrorUnauthorized, type StorageBuckets } from "../index.js";

export const storageBucketsTests = (
  useStorageBuckets: () => StorageBuckets,
  endpoint: string,
  token: string,
) => {
  describe.concurrent("Storage buckets", () => {
    let buckets: StorageBuckets;
    beforeAll(() => {
      buckets = useStorageBuckets();
    });

    it("stores, retrieves and deletes bytes under a key", async () => {
      const key = crypto.randomUUID();
      const bytes = Uint8Array.of(0, 128, 255);
      await expect(buckets.get(endpoint, key)).rejects.toThrow(GraffitiErrorNotFound);

      await buckets.put(endpoint, key, bytes, token);
      try {
        expect(await buckets.get(endpoint, key, { maxBytes: bytes.length })).toEqual(
          bytes,
        );
      } finally {
        await buckets.delete(endpoint, key, token);
      }

      await expect(buckets.get(endpoint, key)).rejects.toThrow(GraffitiErrorNotFound);
    });

    it("can delete the same key twice", async () => {
      const key = crypto.randomUUID();
      await buckets.put(endpoint, key, Uint8Array.of(1), token);
      await buckets.delete(endpoint, key, token);
      await buckets.delete(endpoint, key, token);
      expect(await buckets.has(endpoint, key)).toBe(false);
    });

    it("a fresh read sees a write after a cacheable miss", async () => {
      const key = crypto.randomUUID();
      await expect(buckets.get(endpoint, key, { refresh: false })).rejects.toThrow(
        GraffitiErrorNotFound,
      );
      const bytes = Uint8Array.of(42);
      await buckets.put(endpoint, key, bytes, token);
      try {
        expect(await buckets.get(endpoint, key, { refresh: true })).toEqual(bytes);
      } finally {
        await buckets.delete(endpoint, key, token);
      }
    });

    it("checks for a key before and after writes and deletion", async () => {
      const key = crypto.randomUUID();
      expect(await buckets.has(endpoint, key)).toBe(false);
      try {
        await buckets.put(endpoint, key, new Uint8Array(), token);
        expect(await buckets.has(endpoint, key)).toBe(true);
        await buckets.put(endpoint, key, Uint8Array.of(42), token);
        expect(await buckets.has(endpoint, key)).toBe(true);
      } finally {
        await buckets.delete(endpoint, key, token);
      }
      expect(await buckets.has(endpoint, key)).toBe(false);
    });

    it("rejects a value larger than the requested limit", async () => {
      const key = crypto.randomUUID();
      const bytes = Uint8Array.of(1, 2, 3);
      await buckets.put(endpoint, key, bytes, token);
      try {
        await expect(
          buckets.get(endpoint, key, { maxBytes: bytes.length - 1 }),
        ).rejects.toThrow(GraffitiErrorTooLarge);
      } finally {
        await buckets.delete(endpoint, key, token);
      }
    });

    it("exports stored keys", async () => {
      const key = crypto.randomUUID();
      await buckets.put(endpoint, key, Uint8Array.of(1), token);
      try {
        const entries = await Array.fromAsync(buckets.export(endpoint, token));
        expect(entries.map((entry) => entry.key)).toContain(key);
      } finally {
        await buckets.delete(endpoint, key, token);
      }
    });

    it("rejects writes, deletions and exports without authorization", async () => {
      const key = crypto.randomUUID();
      const invalid = crypto.randomUUID();
      await expect(
        buckets.put(endpoint, key, Uint8Array.of(1), invalid),
      ).rejects.toThrow(GraffitiErrorUnauthorized);
      await expect(buckets.delete(endpoint, key, invalid)).rejects.toThrow(
        GraffitiErrorUnauthorized,
      );
      await expect(buckets.export(endpoint, invalid).next()).rejects.toThrow(
        GraffitiErrorUnauthorized,
      );
    });
  });
};
