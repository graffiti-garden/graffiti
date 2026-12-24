import { useCloudflareTestEnvironment, decentralizedTestUsers } from "../../../common/custom-cloudflare/tests/environment.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { storageBucketsTests } from "../../../../tests/index.js";
import { StorageBuckets } from "../index.js";
import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";

describe("Storage buckets", async () => {
  useCloudflareTestEnvironment();
  const { bucketEndpoint: endpoint, token } = decentralizedTestUsers[0];
  const storageBuckets = new StorageBuckets();
  const put = (key: string, bytes: Uint8Array) =>
    storageBuckets.put(endpoint, key, bytes, token);
  const remove = (key: string) => storageBuckets.delete(endpoint, key, token);

  afterEach(() => vi.unstubAllGlobals());

  storageBucketsTests(() => new StorageBuckets(), endpoint, token);

  test.each([16, 32769])(
    "conditional GET validates current bytes at size %i",
    async (size) => {
      const key = crypto.randomUUID();
      const url = `${endpoint}/value/${key}`;
      const bytes = new Uint8Array(size).fill(7);
      await put(key, bytes);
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
      await put(key, updated);
      const changed = await fetch(url, {
        headers: { "If-None-Match": etag },
      });
      expect(changed.status).toBe(200);
      expect(changed.headers.get("ETag")).not.toBe(etag);
      expect(new Uint8Array(await changed.arrayBuffer())).toEqual(updated);

      await remove(key);
      for (const condition of [etag, "*"]) {
        const deleted = await fetch(url, {
          headers: { "If-None-Match": condition },
        });
        expect(deleted.status).toBe(404);
      }

      await put(key, updated);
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
    await put(key, bytes);
    const url = `${endpoint}/value/${key}`;

    const calls = vi.mocked(fetch).mockClear();
    const read = () => storageBuckets.get(endpoint, key, { maxBytes: 3, refresh: false });
    await expect(Promise.all([read(), read()])).resolves.toEqual([bytes, bytes]);
    expect(calls).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ cache: "default" }));
    calls.mockClear();
    await storageBuckets.get(endpoint, key, { maxBytes: 3 });
    expect(calls).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ cache: "no-cache" }));
    await remove(key);
    expect(calls).toHaveBeenLastCalledWith(url, expect.objectContaining({ method: "DELETE" }));
    const deleted = await fetch(url);
    expect(deleted.status).toBe(404);
    expect(deleted.headers.get("Cache-Control") ?? "").not.toContain("max-age=31536000");
  });

  describe("response bodies", () => {
    test.each([401, 403, 404, 410])(
      "a public bucket returning HTTP %i for an unknown route reports a read failure",
      async (status) => {
        const fetch = vi.fn<typeof globalThis.fetch>(async () =>
          new Response("Unknown route", { status }),
        );
        vi.stubGlobal("fetch", fetch);
        await expect(
          storageBuckets.get(endpoint, "unknown-route", { maxBytes: 256 }),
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
        const reads = Promise.allSettled(Array.from({ length: count }, (_, i) => buckets.get(endpoint, String(i), { maxBytes: 32 * 1024 })));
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
      const results = await Promise.allSettled(["a", "b"].map((key) => buckets.get(endpoint, key, { maxBytes: 16 })));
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
        await buckets.get(endpoint, "large", { maxBytes: 1024 * 1024 });
        await buckets.get(endpoint, "media", { maxBytes: 1024 * 1024, refresh: false });
        expect(timeout).not.toHaveBeenCalled();
        await buckets.get(endpoint, "small", { maxBytes: 32 * 1024, refresh: false });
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
      expect(await storageBuckets.get(endpoint, "key", { maxBytes: bytes.length }))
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
      const result = await storageBuckets.get(endpoint, key, {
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
      await expect(storageBuckets.get(endpoint, "key", { maxBytes: 3 }))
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
      await expect(storageBuckets.get(endpoint, "key"))
        .rejects.toBe(failure);
      expect(body.locked).toBe(false);
    });
  });

  test("overwrites across the small and large storage cutoff", async () => {
    const key = crypto.randomUUID();
    const small = new Uint8Array([1, 2, 3]);
    const large = new Uint8Array(32 * 1024 + 1).fill(42);
    const otherLarge = new Uint8Array(32 * 1024 + 1).fill(43);

    await put(key, large);
    expect(await storageBuckets.get(endpoint, key)).toEqual(large);

    await put(key, otherLarge);
    // A successful local overwrite invalidates the previous download.
    expect(await storageBuckets.get(endpoint, key, { refresh: false }))
      .toEqual(otherLarge);
    expect(await storageBuckets.get(endpoint, key)).toEqual(otherLarge);

    await put(key, small);
    expect(await storageBuckets.get(endpoint, key)).toEqual(small);

    await put(key, large);
    expect(await storageBuckets.get(endpoint, key)).toEqual(large);

    await remove(key);
    await expect(storageBuckets.get(endpoint, key)).rejects.toThrow(
      GraffitiErrorNotFound,
    );
  });

  test("batch reads arbitrary keys from one bucket", async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const missing = crypto.randomUUID();
    const small = new Uint8Array([1, 2, 3]);
    const large = new Uint8Array(32 * 1024 + 1).fill(7);
    await put(first, small);
    await put(second, large);
    const batch = (keys: string[], maxValueBytes: number) =>
      fetch(endpoint + "/values", {
        method: "POST",
        headers: { "Content-Type": "application/cbor" },
        body: dagCborEncode({ keys, maxValueBytes }).slice(),
      });
    try {
      const response = await batch([first, missing, second, first], small.length);
      expect(response.status).toBe(200);
      expect(dagCborDecode(await response.arrayBuffer())).toMatchObject({
        results: [
          { status: 200, value: small, etag: expect.any(String) },
          { status: 404 },
          { status: 413 },
          { status: 200, value: small },
        ],
      });
      const largeResponse = await batch([second], large.length);
      expect(largeResponse.status).toBe(200);
      expect(dagCborDecode(await largeResponse.arrayBuffer())).toMatchObject({
        results: [{ status: 200, value: large }],
      });
      expect((await batch([first, second], 1024 * 1024)).status).toBe(400);

      const settled = await Promise.allSettled([
        storageBuckets.get(endpoint, first, { maxBytes: small.length }),
        storageBuckets.get(endpoint, missing, { maxBytes: small.length }),
        storageBuckets.get(endpoint, second, { maxBytes: small.length }),
      ]);
      expect(settled[0]).toEqual({ status: "fulfilled", value: small });
      expect(settled[1].status).toBe("rejected");
      expect((settled[1] as PromiseRejectedResult).reason).toBeInstanceOf(GraffitiErrorNotFound);
      expect(settled[2].status).toBe("rejected");
      expect((settled[2] as PromiseRejectedResult).reason).toBeInstanceOf(GraffitiErrorTooLarge);
      expect(await storageBuckets.get(endpoint, second)).toEqual(large);
    } finally {
      await remove(first);
      await remove(second);
    }
  });

  test("an invalid key cannot disrupt other reads in a batch", async () => {
    const key = crypto.randomUUID();
    const value = Uint8Array.of(42);
    await put(key, value);
    try {
      const reads = [key, "", "x".repeat(256), key].map((id) =>
        storageBuckets.get(endpoint, id, { maxBytes: 1 }),
      );
      expect(await Promise.allSettled(reads)).toEqual([
        { status: "fulfilled", value },
        { status: "rejected", reason: expect.any(GraffitiErrorNotFound) },
        { status: "rejected", reason: expect.any(GraffitiErrorNotFound) },
        { status: "fulfilled", value },
      ]);
    } finally {
      await remove(key);
    }
  });

  test("accepts a full batch of maximum-length Unicode keys", async () => {
    const key = "界".repeat(255);
    const body = dagCborEncode({
      keys: Array(32).fill(key),
      maxValueBytes: 0,
    }).slice();
    expect(body.byteLength).toBeGreaterThan(16 * 1024);
    const response = await fetch(`${endpoint}/values`, {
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

  test.each(["supported", "unsupported"])(
    "bounded reads use one batch when possible (batches %s)",
    async (support) => {
      const buckets = new StorageBuckets();
      const keys = [crypto.randomUUID(), crypto.randomUUID()];
      const values = [Uint8Array.of(1), Uint8Array.of(2)];
      await Promise.all(keys.map((key, i) => put(key, values[i])));
      try {
        const calls = vi.mocked(fetch).mockClear();
        if (support === "unsupported")
          calls.mockResolvedValueOnce(new Response("Not found", { status: 404 }));

        const read = () => Promise.all(
          keys.map((key) => buckets.get(endpoint, key, { maxBytes: 1 })),
        );
        expect(await read()).toEqual(values);
        expect(calls).toHaveBeenCalledWith(
          endpoint + "/values",
          expect.objectContaining({ method: "POST" }),
        );
        if (support === "supported") {
          expect(calls).toHaveBeenCalledOnce();
        } else {
          // Once the bucket reports no batch support, use individual GETs.
          expect(await read()).toEqual(values);
          expect(calls.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
        }
      } finally {
        await Promise.all(keys.map(remove));
      }
    },
  );

  test("a batch error does not disable batching or fall back to GET", async () => {
    const calls = vi.fn<typeof fetch>(async () =>
      new Response("Batch limit exceeded", { status: 413 }),
    );
    vi.stubGlobal("fetch", calls);
    const buckets = new StorageBuckets();
    const readPair = () => Promise.all(
      ["a", "b"].map((key) => buckets.get(endpoint, key, { maxBytes: 1 })),
    );
    await expect(readPair()).rejects.toThrow("Batch limit exceeded");
    await expect(readPair()).rejects.toThrow("Batch limit exceeded");
    expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
  });

  test("export rejects malformed CBOR bodies", async () => {
    for (const body of [null, { cursor: "" }, { cursor: 3 }]) {
      const response = await fetch(`${endpoint}/export`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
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
      const key = crypto.randomUUID();
      keys.add(key);

      const input = "Hello world " + i;
      const bytes = new TextEncoder().encode(input);
      await put(key, bytes);
    }

    const calls = vi.mocked(fetch).mockClear();
    const retrievedKeys = new Set<string>();
    for await (const { key } of storageBuckets.export(endpoint, token)) {
      if (keys.has(key)) retrievedKeys.add(key);
    }
    expect(retrievedKeys).toEqual(keys);
    expect(calls.mock.calls.length).toBeGreaterThan(1);
    for (const [i, [url, init]] of calls.mock.calls.entries()) {
      expect(String(url)).toBe(endpoint + "/export");
      expect(init?.method).toBe("POST");
      expect(dagCborDecode(init!.body as Uint8Array)).toEqual(
        i === 0 ? {} : expect.objectContaining({ cursor: expect.anything() }),
      );
    }

    const unauthorized = await fetch(`${endpoint}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/cbor", Authorization: "Bearer invalid-token" },
      body: dagCborEncode({}).slice(),
    });
    expect(unauthorized.status).toBe(401);

    // Delete all the keys
    for (const key of keys) {
      await remove(key);
    }
  }, 1000000);
});
