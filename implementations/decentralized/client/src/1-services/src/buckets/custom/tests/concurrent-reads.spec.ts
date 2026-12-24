import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { decode, encode } from "@ipld/dag-cbor";
import { afterEach, expect, test, vi } from "vitest";
import { StorageBuckets } from "../index.js";

const endpoint = "https://example.test/bucket";

afterEach(() => vi.unstubAllGlobals());

test("a key appears once in a batch, even when another caller joins after dispatch", async () => {
  const buckets = new StorageBuckets();
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>(() => {
    started.resolve();
    return reply.promise;
  });
  vi.stubGlobal("fetch", fetch);

  const read = (key: string) => buckets.get(endpoint, key, { maxBytes: 2 });
  const reads = [read("a"), read("b"), read("a")];
  await started.promise;
  reads.push(read("a"));
  reply.resolve(
    new Response(
      encode({
        results: [
          { status: 200, value: Uint8Array.of(1) },
          { status: 200, value: Uint8Array.of(2) },
        ],
      }).slice(),
    ),
  );

  const results = await Promise.allSettled(reads);
  expect(fetch).toHaveBeenCalledOnce();
  expect(decode(fetch.mock.calls[0][1]!.body as Uint8Array)).toEqual({
    keys: ["a", "b"],
    maxValueBytes: 2,
  });
  const [first, other, repeated, late] = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  first[0] = 9;
  expect(other[0]).toBe(2);
  expect(repeated[0]).toBe(1);
  expect(late[0]).toBe(1);
});

test("batches only the missing values on a cacheable read", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)))
    .mockImplementation(async () => new Response(encode({
      results: [
        { status: 200, value: Uint8Array.of(2) },
        { status: 200, value: Uint8Array.of(3) },
      ],
    }).slice()));
  vi.stubGlobal("fetch", fetch);
  const read = (key: string) => buckets.get(endpoint, key, { maxBytes: 1, refresh: false });
  await read("cached");
  fetch.mockClear();

  const values = await Promise.all(["a", "cached", "b"].map(read));
  expect(values.map(value => value[0])).toEqual([2, 1, 3]);
  expect(fetch).toHaveBeenCalledOnce();
  const [, init] = fetch.mock.calls[0];
  expect(decode(init!.body as Uint8Array)).toEqual({ keys: ["a", "b"], maxValueBytes: 1 });
  expect(init?.signal).toBeInstanceOf(AbortSignal);
});

test("checks distinct keys together without requesting their values", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    new Response(encode({
      results: [
        { status: 413 },
        { status: 200, value: new Uint8Array() },
        { status: 404 },
      ],
    }).slice()),
  );
  vi.stubGlobal("fetch", fetch);
  const checks = ["large", "empty", "absent", "large"].map(key => buckets.has(endpoint, key));
  expect(await Promise.all(checks)).toEqual([true, true, false, true]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(decode(fetch.mock.calls[0][1]!.body as Uint8Array)).toEqual({
    keys: ["large", "empty", "absent"],
    maxValueBytes: 0,
  });
});

test("a batch failure cannot establish presence or absence", async () => {
  const buckets = new StorageBuckets();
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response("Rejected", { status: 413 }))
    .mockResolvedValueOnce(new Response(new Uint8Array(33 * 1024)))
    .mockRejectedValueOnce(new TypeError("Offline")));
  for (const key of ["request", "response", "offline"])
    await expect(buckets.has(endpoint, key)).rejects.toBeInstanceOf(Error);
});

test("a bucket without batch support checks the key without disturbing the HTTP cache", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("Unknown route", { status: 404 }))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)))
    .mockResolvedValueOnce(new Response("Value not found", { status: 404 }))
    .mockResolvedValueOnce(new Response("Unknown route", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  expect(await buckets.has(endpoint, "live")).toBe(true);
  expect(fetch.mock.calls[1][1]?.cache).toBe("no-store");
  expect(await buckets.has(endpoint, "missing")).toBe(false);
  await expect(buckets.has(endpoint, "unknown")).rejects.toThrow("Unknown route");
});

test("shares reads only for the same bucket, key, byte limit and freshness", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn(async () => new Response(Uint8Array.of(1, 2)));
  vi.stubGlobal("fetch", fetch);

  const results = await Promise.allSettled([
    buckets.get(endpoint, "key", { maxBytes: 2 }),
    buckets.get(endpoint, "key", { maxBytes: 1 }),
    buckets.get(endpoint + "-other", "key", { maxBytes: 2 }),
    buckets.get(endpoint, "key", { maxBytes: 2, refresh: false }),
    // Explicit refresh and the default request the same fresh value.
    buckets.get(endpoint, "key", { maxBytes: 2, refresh: true }),
  ]);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(results[1]).toMatchObject({ reason: expect.any(GraffitiErrorTooLarge) });
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(4);
});

test.each([true, false])(
  "shares concurrent downloads but returns independent byte arrays (refresh: %s)",
  async (refresh) => {
    const buckets = new StorageBuckets();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(Uint8Array.of(1)));
    vi.stubGlobal("fetch", fetch);
    const read = () => buckets.get(endpoint, "large", { maxBytes: 1024 * 1024, refresh });
    const [first, second] = await Promise.all([read(), read()]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1]?.cache).toBe(refresh ? "no-cache" : "default");
    first[0] = 9;
    expect(second[0]).toBe(1);
    expect(await read()).toEqual(Uint8Array.of(1));
    expect(fetch).toHaveBeenCalledTimes(refresh ? 2 : 1);
  },
);

test("refresh: false reuses a missing value until a refresh finds it", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("Value not found", { status: 404 }))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)));
  vi.stubGlobal("fetch", fetch);
  const read = () => buckets.get(endpoint, "key", { refresh: false, maxBytes: 1 });
  await Promise.all([read(), read()].map((result) =>
    expect(result).rejects.toBeInstanceOf(GraffitiErrorNotFound),
  ));
  await expect(read()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0][1]?.cache).toBe("default");

  const fresh = await buckets.get(endpoint, "key", { refresh: true });
  expect(fresh).toEqual(Uint8Array.of(1));
  expect(fetch.mock.calls[1][1]?.cache).toBe("no-cache");
  await expect(read()).resolves.toEqual(fresh);
});

test("cacheable misses expire and are scoped to the bucket and key", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("Value not found", { status: 404 }))
    .mockImplementation(async () => new Response(Uint8Array.of(1)));
  vi.stubGlobal("fetch", fetch);
  const read = (bucket = endpoint, key = "key") =>
    buckets.get(bucket, key, { refresh: false });
  await expect(read()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(read(endpoint, "other")).resolves.toEqual(Uint8Array.of(1));
  await expect(read(endpoint + "-other")).resolves.toEqual(Uint8Array.of(1));
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  try {
    await expect(read()).resolves.toEqual(Uint8Array.of(1));
  } finally {
    clock.mockRestore();
  }
});

test.each([false, true])("a write invalidates a miss (read still pending: %s)", async (pending) => {
  const buckets = new StorageBuckets();
  const reply = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(reply.promise)
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)));
  vi.stubGlobal("fetch", fetch);
  const read = () => buckets.get(endpoint, "key", { refresh: false });
  const miss = expect(read()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  const put = () => buckets.put(endpoint, "key", Uint8Array.of(1), "token");
  if (pending) {
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await put();
  }
  reply.resolve(new Response("Value not found", { status: 404 }));
  await miss;
  if (!pending) await put();
  await expect(read()).resolves.toEqual(Uint8Array.of(1));
});

test("a missing route is never a cached miss for a key", async () => {
  const buckets = new StorageBuckets();
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(new Response("Unknown route", { status: 404 })));
  await expect(buckets.get(endpoint, "key", { refresh: false })).rejects.toThrow(
    "Unknown route",
  );
});

test("shares a pending failure and checks the bucket again after each result", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(new TypeError("Offline"))
    .mockResolvedValueOnce(new Response(Uint8Array.of(1)))
    .mockResolvedValueOnce(new Response("Value not found", { status: 404 }));
  vi.stubGlobal("fetch", fetch);

  const read = () => buckets.get(endpoint, "key");
  const failures = await Promise.allSettled([read(), read()]);
  for (const failure of failures)
    expect(failure).toMatchObject({ reason: expect.any(TypeError) });
  expect(fetch).toHaveBeenCalledOnce();
  await expect(read()).resolves.toEqual(Uint8Array.of(1));
  await expect(read()).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test.each(["put", "delete"])(
  "%s separates reads started before, during and after the write",
  async (operation) => {
    const buckets = new StorageBuckets();
    const before = Promise.withResolvers<Response>();
    const write = Promise.withResolvers<Response>();
    const during = Promise.withResolvers<Response>();
    const after = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(before.promise)
      .mockReturnValueOnce(write.promise)
      .mockReturnValueOnce(during.promise)
      .mockReturnValueOnce(after.promise);
    vi.stubGlobal("fetch", fetch);

    const read = () => buckets.get(endpoint, "key");
    const first = read();
    const change =
      operation === "put"
        ? buckets.put(endpoint, "key", Uint8Array.of(3), "token")
        : buckets.delete(endpoint, "key", "token");
    const second = read();
    write.resolve(new Response(null, { status: 204 }));
    await change;
    const third = read();

    before.resolve(new Response(Uint8Array.of(1)));
    during.resolve(new Response(Uint8Array.of(2)));
    await expect(first).resolves.toEqual(Uint8Array.of(1));
    await expect(second).resolves.toEqual(Uint8Array.of(2));

    // Finishing an older read must leave the newer one available to join.
    const fourth = read();
    after.resolve(
      operation === "put"
        ? new Response(Uint8Array.of(3))
        : new Response("Value not found", { status: 404 }),
    );
    const results = await Promise.allSettled([third, fourth]);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const result of results) {
      if (operation === "put")
        expect(result).toEqual({ status: "fulfilled", value: Uint8Array.of(3) });
      else expect(result).toMatchObject({ reason: expect.any(GraffitiErrorNotFound) });
    }
  },
);

test("each key from a batch is reusable even after a deletion", async () => {
  const buckets = new StorageBuckets();
  const size = 70_000;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    if (init?.method === "POST") {
      const { keys, maxValueBytes } = decode(init.body as Uint8Array) as {
        keys: string[];
        maxValueBytes: number;
      };
      const results = keys.map(key => maxValueBytes === 0
        ? { status: 404 }
        : { status: 200, value: new Uint8Array(size).fill(key === "a" ? 1 : 2) }
      );
      return new Response(encode({ results }).slice());
    }
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    return new Response("Value not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  const [first] = await Promise.all(
    ["a", "b"].map(key => buckets.get(endpoint, key, { maxBytes: size })),
  );
  first[0] = 9;
  const previous = (key: string) =>
    buckets.get(endpoint, key, { refresh: false, maxBytes: size });
  expect((await previous("b"))[0]).toBe(2);
  await expect(
    buckets.get(endpoint, "b", { maxBytes: size - 1, refresh: false }),
  ).rejects.toBeInstanceOf(GraffitiErrorTooLarge);
  expect(fetch).toHaveBeenCalledOnce();

  await buckets.delete(endpoint, "a", "token");
  expect(await buckets.has(endpoint, "a")).toBe(false);
  await expect(buckets.get(endpoint, "a", { maxBytes: size })).rejects.toBeInstanceOf(
    GraffitiErrorNotFound,
  );
  const calls = fetch.mock.calls.length;
  expect((await previous("a"))[0]).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(calls);
});

test("a partial batch needs no positive timer delay", async () => {
  // Chromium can throttle even a 2 ms timer in a hidden cross-origin iframe.
  vi.useFakeTimers();
  try {
    const buckets = new StorageBuckets();
    const fetch = vi.fn(async () => new Response(encode({
      results: [1, 2].map((n) => ({ status: 200, value: Uint8Array.of(n) })),
    }).slice()));
    vi.stubGlobal("fetch", fetch);
    const reads = ["a", "b"].map((key) => buckets.get(endpoint, key, { maxBytes: 100 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledOnce();
    await Promise.all(reads);
  } finally {
    vi.useRealTimers();
  }
});

test("records with different sizes share a batch and keep their individual limits", async () => {
  const buckets = new StorageBuckets();
  const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => {
    if (init?.method !== "POST") return new Response(new Uint8Array(256));
    const { keys } = decode(init.body as Uint8Array) as { keys: string[] };
    return new Response(encode({
      results: keys.map((key) => ({
        status: 200,
        value: new Uint8Array(key === "200" ? 201 : Number(key)),
      })),
    }).slice());
  });
  vi.stubGlobal("fetch", fetch);
  const reads = Array.from({ length: 32 }, (_, i) =>
    buckets.get(endpoint, String(200 + i), { maxBytes: 200 + i }),
  );
  const results = await Promise.allSettled(reads);
  expect(fetch).toHaveBeenCalledOnce();
  expect(results[0]).toMatchObject({ reason: expect.any(GraffitiErrorTooLarge) });
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(31);
});

test("a failed GET cannot download an unbounded error body", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(64 * 1024)); },
    pull(controller) { controller.close(); },
    cancel,
  }, { highWaterMark: 0 });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 404 })));
  await expect(new StorageBuckets().get(endpoint, "error", { maxBytes: 16 }))
    .rejects.toMatchObject({ name: "Error" });
  expect(cancel).toHaveBeenCalledOnce();
});
