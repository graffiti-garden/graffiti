import { useCloudflareTestEnvironment, decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { storageBucketsTests } from "../../../../tests/index.js";
import { StorageBuckets } from "../index.js";
import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";

describe("Storage buckets", async () => {
  useCloudflareTestEnvironment();
  const { bucketEndpoint: storageBucketEndpoint, token: storageBucketToken } = decentralizedTestUsers[0];
  const storageBuckets = new StorageBuckets();

  storageBucketsTests(
    () => new StorageBuckets(),
    storageBucketEndpoint,
    storageBucketToken,
  );

  test.each([16, 32769])(
    "conditional GET validates current bytes at size %i",
    async (size) => {
      const key = crypto.randomUUID();
      const url = `${storageBucketEndpoint}/value/${key}`;
      const bytes = new Uint8Array(size).fill(7);
      await storageBuckets.put(
        storageBucketEndpoint,
        key,
        bytes,
        storageBucketToken,
      );
      const initial = await fetch(url);
      const etag = initial.headers.get("ETag")!;
      expect(etag).toMatch(/^"[^"]+"$/);
      expect(initial.headers.get("Cache-Control")).toBe("private, max-age=31536000, must-revalidate");
      expect(new Uint8Array(await initial.arrayBuffer())).toEqual(bytes);

      for (const condition of [
        etag,
        `W/${etag}`,
        `"unrelated", W/${etag}`,
        `W/"unrelated,tag", ${etag}`,
        "*",
      ]) {
        const response = await fetch(url, {
          headers: { "If-None-Match": condition },
        });
        expect(response.status, condition).toBe(304);
        expect(response.headers.get("ETag")).toBe(etag);
        expect(response.headers.get("Cache-Control")).toBe("private, max-age=31536000, must-revalidate");
        expect((await response.arrayBuffer()).byteLength).toBe(0);
      }

      const mismatch = await fetch(url, {
        headers: { "If-None-Match": '"different"' },
      });
      expect(mismatch.status).toBe(200);
      expect(new Uint8Array(await mismatch.arrayBuffer())).toEqual(bytes);

      // Malformed validators (including previously emitted bare hashes)
      // cause a full read without reaching R2's strict condition parser.
      // An empty but valid entity-tag is also a miss for these objects.
      for (const condition of [
        etag.slice(1, -1),
        '"unterminated',
        `${etag} junk`,
        '""',
      ]) {
        const response = await fetch(url, {
          headers: { "If-None-Match": condition },
        });
        expect(response.status, condition).toBe(200);
        expect(response.headers.get("ETag")).toBe(etag);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      }

      const updated = new Uint8Array(size).fill(8);
      await storageBuckets.put(
        storageBucketEndpoint,
        key,
        updated,
        storageBucketToken,
      );
      const changed = await fetch(url, {
        headers: { "If-None-Match": etag },
      });
      expect(changed.status).toBe(200);
      expect(changed.headers.get("ETag")).not.toBe(etag);
      expect(new Uint8Array(await changed.arrayBuffer())).toEqual(updated);

      await storageBuckets.delete(storageBucketEndpoint, key, storageBucketToken);
      for (const condition of [etag, "*"]) {
        const deleted = await fetch(url, {
          headers: { "If-None-Match": condition },
        });
        expect(deleted.status).toBe(404);
      }

      await storageBuckets.put(
        storageBucketEndpoint,
        key,
        updated,
        storageBucketToken,
      );
      const recreated = await fetch(url, {
        headers: { "If-None-Match": etag },
      });
      expect(recreated.status).toBe(200);
      expect(new Uint8Array(await recreated.arrayBuffer())).toEqual(updated);
    },
  );

  test("cacheable reads use native GETs while verification remains fresh", async () => {
    const key = crypto.randomUUID();
    const bytes = new Uint8Array([1, 2, 3]);
    await storageBuckets.put(storageBucketEndpoint, key, bytes, storageBucketToken);
    const url = `${storageBucketEndpoint}/value/${key}`;

    const original = globalThis.fetch;
    const calls: { url: string; cache?: RequestCache; method?: string }[] = [];
    globalThis.fetch = (input, init) => {
      calls.push({ url: String(input), cache: init?.cache, method: init?.method });
      return original(input, init);
    };
    try {
      const read = () => storageBuckets.get(storageBucketEndpoint, key, {
        maxBytes: 3,
        refresh: false,
      });
      await expect(Promise.all([read(), read()])).resolves.toEqual([bytes, bytes]);
      expect(calls).toEqual([{ url, cache: "default", method: undefined }]);
      calls.length = 0;
      await storageBuckets.get(storageBucketEndpoint, key, { maxBytes: 3 });
      expect(calls).toEqual([{ url, cache: "no-cache", method: undefined }]);
      await storageBuckets.delete(storageBucketEndpoint, key, storageBucketToken);
      expect(calls.at(-1)).toMatchObject({ url, method: "DELETE" });
    } finally {
      globalThis.fetch = original;
    }
    const deleted = await fetch(url);
    expect(deleted.status).toBe(404);
    expect(deleted.headers.get("Cache-Control") ?? "").not.toContain("max-age=31536000");
  });

  describe("response bodies", () => {
    afterEach(() => vi.unstubAllGlobals());

    test.each([401, 403, 404, 410])(
      "a public bucket returning HTTP %i for an unknown route reports a read failure",
      async (status) => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
          new Response("Unknown route", { status }),
        );
        vi.stubGlobal("fetch", fetch);
        await expect(
          storageBuckets.get(storageBucketEndpoint, "unknown-route", { maxBytes: 256 }),
        ).rejects.toMatchObject({ name: "Error", message: "Unknown route" });
        const [, init] = fetch.mock.calls[0];
        expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      },
    );

    test.each([
      { count: 1, phase: "headers" }, { count: 1, phase: "body" },
      { count: 2, phase: "headers" }, { count: 2, phase: "body" },
    ])("bounds $count validation reads stalled at $phase", async ({ count, phase }) => {
      const controller = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
      const failure = new DOMException("Read timed out", "TimeoutError");
      let body: ReadableStream<Uint8Array> | undefined;
      const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
        const signal = init?.signal;
        expect(signal).toBe(controller.signal);
        if (phase === "headers") return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
        body = new ReadableStream({ start(stream) {
          signal?.addEventListener("abort", () => stream.error(signal.reason), { once: true });
        } });
        return new Response(body);
      });
      vi.stubGlobal("fetch", fetch);
      try {
        const buckets = new StorageBuckets();
        const reads = Promise.allSettled(Array.from({ length: count }, (_, i) => buckets.get(storageBucketEndpoint, String(i), { maxBytes: 32 * 1024 })));
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        controller.abort(failure);
        expect(await reads).toEqual(Array.from({ length: count }, () => ({ status: "rejected", reason: failure })));
        expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
        if (body) expect(body.locked).toBe(false);
      } finally { timeout.mockRestore(); }
    });

    test("bounds a decoded batch body before parsing it", async () => {
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>({
        pull(stream) { stream.enqueue(new Uint8Array(64 * 1024)); }, cancel,
      }, { highWaterMark: 0 });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "Content-Length": "1", "Content-Encoding": "gzip" } })));
      const buckets = new StorageBuckets();
      const results = await Promise.allSettled(["a", "b"].map((key) => buckets.get(storageBucketEndpoint, key, { maxBytes: 16 })));
      for (const result of results) {
        expect(result).toMatchObject({ status: "rejected", reason: expect.any(Error) });
        // A malformed batch cannot establish the size of either value.
        if (result.status === "rejected") expect(result.reason).not.toBeInstanceOf(GraffitiErrorTooLarge);
      }
      expect(cancel).toHaveBeenCalledOnce();
      expect(body.locked).toBe(false);
    });

    test("only small bounded reads have a deadline, including cache misses", async () => {
      const timeout = vi.spyOn(AbortSignal, "timeout");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1]))));
      try {
        const buckets = new StorageBuckets();
        await buckets.get(storageBucketEndpoint, "large", { maxBytes: 1024 * 1024 });
        await buckets.get(storageBucketEndpoint, "media", { maxBytes: 1024 * 1024, refresh: false });
        expect(timeout).not.toHaveBeenCalled();
        await buckets.get(storageBucketEndpoint, "small", { maxBytes: 32 * 1024, refresh: false });
        expect(timeout).toHaveBeenCalledExactlyOnceWith(30_000);
      } finally { timeout.mockRestore(); }
    });

    test.each([
      { wireLength: 44, encoding: "gzip" },
      { wireLength: 84, encoding: "gzip" },
      { wireLength: 44, encoding: undefined },
      { wireLength: 84, encoding: undefined },
    ])("reads decoded bytes with wire length $wireLength and encoding $encoding", async ({ wireLength, encoding }) => {
      const bytes = new Uint8Array(64).fill(42);
      // Fetch yields decoded bytes; CORS may hide the encoding header while
      // exposing Content-Length. Either wire length can be valid.
      const headers = new Headers({ "Content-Length": String(wireLength) });
      if (encoding) headers.set("Content-Encoding", encoding);
      vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes.slice(), { headers })));
      expect(await storageBuckets.get(storageBucketEndpoint, "key", { maxBytes: bytes.length }))
        .toEqual(bytes);
    });

    test.each([0, 4])("accepts exactly %i bytes without length headers", async (size) => {
      const bytes = new Uint8Array(size).fill(42);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 2));
          controller.enqueue(bytes.slice(2));
          controller.close();
        },
      });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
      const key = crypto.randomUUID();
      const result = await storageBuckets.get(storageBucketEndpoint, key, {
        maxBytes: size,
        refresh: false,
      });
      expect(result).toEqual(bytes);
      expect(body.locked).toBe(false);
    });

    test.each(["pending", "rejecting"] as const)("cancels oversized bodies despite %s cleanup", async (cleanup) => {
      let pulls = 0;
      const cancel = vi.fn(() => cleanup === "pending"
        ? new Promise<void>(() => {})
        : Promise.reject(new Error("Cancellation failed")));
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls++;
          controller.enqueue(new Uint8Array([1, 2]));
        },
        cancel,
      }, { highWaterMark: 0 });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
        headers: { "Content-Length": "2" },
      })));
      await expect(storageBuckets.get(storageBucketEndpoint, "key", { maxBytes: 3 }))
        .rejects.toThrow("Value exceeds maximum byte limit");
      expect(cancel).toHaveBeenCalledOnce();
      expect(pulls).toBe(2);
      expect(body.locked).toBe(false);
    });

    test("propagates a failed body read instead of returning partial bytes", async () => {
      const failure = new Error("Connection lost");
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(failure);
          else {
            controller.enqueue(new Uint8Array([1, 2]));
            sent = true;
          }
        },
      }, { highWaterMark: 0 });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(body, {
        headers: { "Content-Length": "4" },
      })));
      await expect(storageBuckets.get(storageBucketEndpoint, "key"))
        .rejects.toBe(failure);
      expect(body.locked).toBe(false);
    });
  });

  test("overwrites across the small and large storage cutoff", async () => {
    const key = crypto.randomUUID();
    const small = new Uint8Array([1, 2, 3]);
    const large = new Uint8Array(32 * 1024 + 1).fill(42);
    const otherLarge = new Uint8Array(32 * 1024 + 1).fill(43);

    await storageBuckets.put(storageBucketEndpoint, key, large, storageBucketToken);
    expect(await storageBuckets.get(storageBucketEndpoint, key)).toEqual(large);

    await storageBuckets.put(storageBucketEndpoint, key, otherLarge, storageBucketToken);
    // A successful local overwrite invalidates the previous download.
    expect(await storageBuckets.get(storageBucketEndpoint, key, { refresh: false }))
      .toEqual(otherLarge);
    expect(await storageBuckets.get(storageBucketEndpoint, key)).toEqual(otherLarge);

    await storageBuckets.put(storageBucketEndpoint, key, small, storageBucketToken);
    expect(await storageBuckets.get(storageBucketEndpoint, key)).toEqual(small);

    await storageBuckets.put(storageBucketEndpoint, key, large, storageBucketToken);
    expect(await storageBuckets.get(storageBucketEndpoint, key)).toEqual(large);

    await storageBuckets.delete(storageBucketEndpoint, key, storageBucketToken);
    await expect(storageBuckets.get(storageBucketEndpoint, key)).rejects.toThrow(
      GraffitiErrorNotFound,
    );
  });

  test("batch reads arbitrary keys from one bucket", async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const missing = crypto.randomUUID();
    const small = new Uint8Array([1, 2, 3]);
    const large = new Uint8Array(32 * 1024 + 1).fill(7);
    await storageBuckets.put(storageBucketEndpoint, first, small, storageBucketToken);
    await storageBuckets.put(storageBucketEndpoint, second, large, storageBucketToken);
    try {
      const response = await fetch(`${storageBucketEndpoint}/values`, {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: dagCborEncode({
          keys: [first, missing, second, first],
          maxValueBytes: small.length,
        }).slice(),
      });
      expect(response.status).toBe(200);
      const decoded = dagCborDecode(await response.arrayBuffer()) as {
        results: Array<{ status: number; value?: Uint8Array; etag?: string }>;
      };
      expect(decoded.results.map(({ status }) => status)).toEqual([200, 404, 413, 200]);
      expect(decoded.results[0].value).toEqual(small);
      expect(decoded.results[0].etag).toBeTypeOf("string");
      expect(decoded.results[3].value).toEqual(small);
      const largeResponse = await fetch(`${storageBucketEndpoint}/values`, {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: dagCborEncode({
          keys: [second],
          maxValueBytes: large.length,
        }).slice(),
      });
      expect(largeResponse.status).toBe(200);
      const largeDecoded = dagCborDecode(await largeResponse.arrayBuffer()) as {
        results: Array<{ status: number; value?: Uint8Array }>;
      };
      expect(largeDecoded.results[0].value).toEqual(large);

      const oversizedResponse = await fetch(`${storageBucketEndpoint}/values`, {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: dagCborEncode({
          keys: [first, second],
          maxValueBytes: 1024 * 1024,
        }).slice(),
      });
      expect(oversizedResponse.status).toBe(400);

      const settled = await Promise.allSettled([
        storageBuckets.get(storageBucketEndpoint, first, { maxBytes: small.length }),
        storageBuckets.get(storageBucketEndpoint, missing, { maxBytes: small.length }),
        storageBuckets.get(storageBucketEndpoint, second, { maxBytes: small.length }),
      ]);
      expect(settled[0]).toEqual({ status: "fulfilled", value: small });
      expect(settled[1].status).toBe("rejected");
      expect((settled[1] as PromiseRejectedResult).reason).toBeInstanceOf(GraffitiErrorNotFound);
      expect(settled[2].status).toBe("rejected");
      expect((settled[2] as PromiseRejectedResult).reason).toBeInstanceOf(GraffitiErrorTooLarge);
      expect(await storageBuckets.get(storageBucketEndpoint, second)).toEqual(large);
    } finally {
      await storageBuckets.delete(storageBucketEndpoint, first, storageBucketToken);
      await storageBuckets.delete(storageBucketEndpoint, second, storageBucketToken);
    }
  });

  test("an invalid key cannot disrupt other reads in a batch", async () => {
    const key = crypto.randomUUID();
    const value = Uint8Array.of(42);
    await storageBuckets.put(storageBucketEndpoint, key, value, storageBucketToken);
    try {
      const reads = [key, "", "x".repeat(256), key].map((id) =>
        storageBuckets.get(storageBucketEndpoint, id, { maxBytes: 1 }),
      );
      expect(await Promise.allSettled(reads)).toEqual([
        { status: "fulfilled", value },
        { status: "rejected", reason: expect.any(GraffitiErrorNotFound) },
        { status: "rejected", reason: expect.any(GraffitiErrorNotFound) },
        { status: "fulfilled", value },
      ]);
    } finally {
      await storageBuckets.delete(storageBucketEndpoint, key, storageBucketToken);
    }
  });

  test("accepts a full batch of maximum-length Unicode keys", async () => {
    const key = "界".repeat(255);
    const body = dagCborEncode({
      keys: Array(32).fill(key),
      maxValueBytes: 0,
    }).slice();
    expect(body.byteLength).toBeGreaterThan(16 * 1024);
    const response = await fetch(`${storageBucketEndpoint}/values`, {
      method: "POST",
      headers: { "Content-Type": "application/cbor" },
      body,
    });
    expect(response.status).toBe(200);
    const decoded = dagCborDecode(await response.arrayBuffer()) as {
      results: Array<{ status: number }>;
    };
    expect(decoded.results.map(({ status }) => status)).toEqual(Array(32).fill(404));
  });

  test("concurrent bounded gets share one batch", async () => {
    const keys = Array.from({ length: 3 }, () => crypto.randomUUID());
    const values = keys.map((_, i) => new Uint8Array([i + 1]));
    for (let i = 0; i < keys.length; i++) {
      await storageBuckets.put(storageBucketEndpoint, keys[i], values[i], storageBucketToken);
    }
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      calls.push(`${request.method} ${request.url}`);
      return originalFetch(input, init);
    };
    try {
      expect(await Promise.all(keys.map((key) =>
        storageBuckets.get(storageBucketEndpoint, key, { maxBytes: 1 }),
      ))).toEqual(values);
      expect(calls.filter((call) => call === `POST ${storageBucketEndpoint}/values`)).toHaveLength(1);
      expect(calls.filter((call) => call.includes("/value/"))).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of keys) {
        await storageBuckets.delete(storageBucketEndpoint, key, storageBucketToken);
      }
    }
  });

  test("falls back to GET when a bucket server does not support batches", async () => {
    const keys = Array.from({ length: 2 }, () => crypto.randomUUID());
    const value = new Uint8Array([42]);
    for (const key of keys) {
      await storageBuckets.put(storageBucketEndpoint, key, value, storageBucketToken);
    }
    const originalFetch = globalThis.fetch;
    let batchAttempts = 0;
    globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST" && request.url === `${storageBucketEndpoint}/values`) {
        batchAttempts++;
        return Promise.resolve(new Response("Not found", { status: 404 }));
      }
      return originalFetch(input, init);
    };
    try {
      const legacyBuckets = new StorageBuckets();
      expect(await Promise.all(keys.map((key) =>
        legacyBuckets.get(storageBucketEndpoint, key, { maxBytes: 1 }),
      ))).toEqual([value, value]);
      expect(await Promise.all(keys.map((key) =>
        legacyBuckets.get(storageBucketEndpoint, key, { maxBytes: 1 }),
      ))).toEqual([value, value]);
      expect(batchAttempts).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      for (const key of keys) {
        await storageBuckets.delete(storageBucketEndpoint, key, storageBucketToken);
      }
    }
  });

  test("a batch error does not disable batching or fall back to GET", async () => {
    const originalFetch = globalThis.fetch;
    let batchAttempts = 0;
    let getAttempts = 0;
    globalThis.fetch = (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST") {
        batchAttempts++;
        return Promise.resolve(new Response("Batch limit exceeded", { status: 413 }));
      }
      getAttempts++;
      return originalFetch(input, init);
    };
    try {
      const buckets = new StorageBuckets();
      const readPair = () => Promise.all([
        buckets.get(storageBucketEndpoint, "a", { maxBytes: 1 }),
        buckets.get(storageBucketEndpoint, "b", { maxBytes: 1 }),
      ]);
      await expect(readPair()).rejects.toThrow("Batch limit exceeded");
      await expect(readPair()).rejects.toThrow("Batch limit exceeded");
      expect(batchAttempts).toBe(2);
      expect(getAttempts).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("export rejects malformed CBOR bodies", async () => {
    for (const body of [null, { cursor: "" }, { cursor: 3 }]) {
      const response = await fetch(`${storageBucketEndpoint}/export`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${storageBucketToken}`,
          "Content-Type": "application/cbor",
        },
        body: dagCborEncode(body).slice(),
      });
      expect(response.status).toBe(400);
    }
  });

  test("export", async () => {
    // Put a whole bunch of stuff so the export needs to page
    const keys = new Set<string>();
    for (let i = 0; i < 256; i++) {
      const key = Math.random().toString(36).substring(2, 15);
      keys.add(key);

      const input = "Hello world " + i;
      const bytes = new TextEncoder().encode(input);
      await storageBuckets.put(
        storageBucketEndpoint,
        key,
        bytes,
        storageBucketToken,
      );
    }

    // Export
    const retrievedKeys = new Set<string>();
    const iterator = storageBuckets.export(
      storageBucketEndpoint,
      storageBucketToken,
    );
    const originalFetch = globalThis.fetch;
    const requests: { url: string; method?: string; body: unknown }[] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input).includes("/export")) requests.push({
        url: String(input), method: init?.method,
        body: dagCborDecode(init!.body as Uint8Array),
      });
      return originalFetch(input, init);
    };
    try {
      for await (const result of iterator) {
        if (keys.has(result.key)) retrievedKeys.add(result.key);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.every((request) => request.url === `${storageBucketEndpoint}/export` && request.method === "POST")).toBe(true);
    expect(requests[0].body).toEqual({});
    expect(requests.slice(1).every((request) =>
      !!request.body && typeof request.body === "object" && "cursor" in request.body,
    )).toBe(true);
    expect(retrievedKeys.size).toEqual(keys.size);

    const unauthorized = await fetch(`${storageBucketEndpoint}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/cbor", Authorization: "Bearer invalid-token" },
      body: dagCborEncode({}).slice(),
    });
    expect(unauthorized.status).toBe(401);

    // Delete all the keys
    for (const key of keys) {
      await storageBuckets.delete(
        storageBucketEndpoint,
        key,
        storageBucketToken,
      );
    }
  }, 1000000);
});
