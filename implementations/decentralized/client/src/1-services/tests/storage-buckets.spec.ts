import { storageBucketFixtures } from "./fixtures.js";
import { describe, expect, test } from "vitest";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { GraffitiErrorUnauthorized } from "../index.js";

describe.each(storageBucketFixtures)("Storage buckets ($name)", ({
  useAdapter, bucketEndpoint: storageBucketEndpoint, token: storageBucketToken,
}) => {
  const storageBuckets = useAdapter();

  test("put, get, delete", async () => {
    const key = Math.random().toString(36).substring(2, 15);
    const input = "Hello world";
    const bytes = new TextEncoder().encode(input);

    await expect(
      storageBuckets.get(storageBucketEndpoint, key),
    ).rejects.toThrow(GraffitiErrorNotFound);

    await storageBuckets.put(
      storageBucketEndpoint,
      key,
      bytes,
      storageBucketToken,
    );

    const resultBytes = await storageBuckets.get(
      storageBucketEndpoint,
      key,
      { maxBytes: bytes.length },
    );
    const result = new TextDecoder().decode(resultBytes);
    expect(result).toEqual(input);

    await storageBuckets.delete(
      storageBucketEndpoint,
      key,
      storageBucketToken,
    );

    await expect(
      storageBuckets.get(storageBucketEndpoint, key),
    ).rejects.toThrow(GraffitiErrorNotFound);
  });

  test("get with limit less than object", async () => {
    const key = Math.random().toString(36).substring(2, 15);
    const input = "Hello world";
    const bytes = new TextEncoder().encode(input);

    await storageBuckets.put(
      storageBucketEndpoint,
      key,
      bytes,
      storageBucketToken,
    );

    await expect(
      storageBuckets.get(storageBucketEndpoint, key, { maxBytes: bytes.length - 1 }),
    ).rejects.toThrow();
  });

  test("unauthorized", async () => {
    const key = Math.random().toString(36).substring(2, 15);
    const input = "Hello world";
    const bytes = new TextEncoder().encode(input);

    await expect(
      storageBuckets.put(storageBucketEndpoint, key, bytes, "invalid-token"),
    ).rejects.toThrow(GraffitiErrorUnauthorized);
    await expect(
      storageBuckets.delete(storageBucketEndpoint, key, "invalid-token"),
    ).rejects.toThrow(GraffitiErrorUnauthorized);
    await expect(
      storageBuckets.export(storageBucketEndpoint, "invalid-token").next(),
    ).rejects.toThrow(GraffitiErrorUnauthorized);
  });
});
