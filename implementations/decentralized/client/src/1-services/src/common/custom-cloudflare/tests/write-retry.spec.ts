import { afterEach, expect, test, vi } from "vitest";
import { encode } from "@ipld/dag-cbor";
import { GraffitiErrorForbidden, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { StorageBuckets } from "../../../buckets/custom-cloudflare/index.js";
import { Inboxes } from "../../../inboxes/custom-cloudflare/index.js";

const endpoint = "https://example.test";
const bytes = new Uint8Array([3, 4]);
afterEach(() => vi.unstubAllGlobals());

test("a bucket upload retries the same bytes without a deadline", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError("connection reset"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", request);
  await new StorageBuckets().put(endpoint, "key", bytes, "token");

  expect(request).toHaveBeenCalledTimes(2);
  const [first, second] = request.mock.calls;
  expect(first[1]?.body).toEqual(bytes);
  expect(first[1]?.signal).toBeUndefined();
  expect(second).toEqual(first);
});

test("the bucket reports an oversized upload without retrying it", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 413 }));
  vi.stubGlobal("fetch", request);
  const upload = new StorageBuckets().put(endpoint, "key", bytes, "token");
  await expect(upload).rejects.toBeInstanceOf(GraffitiErrorTooLarge);
  expect(request).toHaveBeenCalledOnce();
});

test("a repeated inbox send uses the same message and returns its ID", async () => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(encode({ id: "accepted" }).slice()));
  vi.stubGlobal("fetch", request);

  const object = {
    url: "graffiti:example",
    actor: "did:example:alice",
    channels: [],
    value: {},
  };
  expect(await new Inboxes().send(endpoint, object, bytes)).toBe("accepted");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
});

test("a failed retry is returned to the caller without scheduling another write", async () => {
  const request = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("offline"));
  vi.stubGlobal("fetch", request);
  await expect(new StorageBuckets().delete(endpoint, "key", "token")).rejects.toThrow(
    "offline",
  );
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  new Response(null, { status: 403 }),
  new Response(null, { status: 429 }),
  new Response(null, { status: 503, headers: { "Retry-After": "60" } }),
])(
  "does not immediately retry HTTP $status with no permission or a server backoff",
  async (response) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal("fetch", request);
    const write = new StorageBuckets().put(endpoint, "key", bytes, "token");
    if (response.status === 403)
      await expect(write).rejects.toBeInstanceOf(GraffitiErrorForbidden);
    else await expect(write).rejects.toThrow();
    expect(request).toHaveBeenCalledOnce();
  },
);
