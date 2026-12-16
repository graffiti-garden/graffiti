import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { GraffitiErrorNotFound, GraffitiErrorForbidden } from "@graffiti-garden/api";
import { Inboxes } from "../index.js";
import { mockCacheStorage } from "../../../../0-shared/tests/mock-cache-storage.js";
import type { Inboxes as InboxService } from "../../../index.js";

const endpoint = "https://example.test/inbox";
const token = "private-access-token";
const id = "one";

function setup() {
  const pin = vi.fn<InboxService["pin"]>().mockResolvedValue();
  const unpin = vi.fn<InboxService["unpin"]>().mockResolvedValue();
  const query = vi.fn<InboxService["query"]>().mockImplementation(async function* () {
    return { cursor: "end" };
  });
  const inboxes = new Inboxes({
    pin,
    unpin,
    query,
    send: vi.fn(),
    export: vi.fn(),
    getAuthorizationEndpoint: vi.fn(),
  });
  return { pin, unpin, inboxes };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("neither pin nor unpin waits for the network, and a later change wins", async () => {
  const { inboxes, pin, unpin } = setup();
  const hold = Promise.withResolvers<void>();
  pin.mockReturnValueOnce(hold.promise);
  await inboxes.pin(endpoint, id, token);
  await vi.advanceTimersByTimeAsync(100);
  expect(pin).toHaveBeenCalledOnce();
  await inboxes.unpin(endpoint, id, token);
  await vi.advanceTimersByTimeAsync(100);
  expect(unpin).not.toHaveBeenCalled();

  hold.resolve();
  await vi.advanceTimersByTimeAsync(100);
  expect(unpin).toHaveBeenCalledExactlyOnceWith(endpoint, id, token);
  await inboxes.pin(endpoint, id, token);
  await vi.advanceTimersByTimeAsync(100);
  expect(pin).toHaveBeenCalledTimes(2);
});

test("a queued pin is cancelled even if it came from another tab", async () => {
  mockCacheStorage();
  const first = setup();
  const other = setup();
  await first.inboxes.pin(endpoint, id, token);
  await other.inboxes.unpin(endpoint, id, token);
  // Either tab can get the background lock and send the latest request.
  await vi.advanceTimersByTimeAsync(100);
  vi.useRealTimers();
  await vi.waitFor(() =>
    expect([...first.unpin.mock.calls, ...other.unpin.mock.calls]).toEqual([
      [endpoint, id, token],
    ]),
  );
  expect(first.pin).not.toHaveBeenCalled();
  expect(other.pin).not.toHaveBeenCalled();
});

test("a repeat request or replay does not send another successful pin", async () => {
  const { inboxes, pin } = setup();
  await Promise.all([
    inboxes.pin(endpoint, id, token),
    inboxes.pin(endpoint, id, token),
  ]);
  await vi.advanceTimersByTimeAsync(100);
  await inboxes.pin(endpoint, id, token);
  await vi.advanceTimersByTimeAsync(100);
  expect(pin).toHaveBeenCalledExactlyOnceWith(endpoint, id, token);
});

test.each(["pin", "unpin"] as const)(
  "accepts a %s request for an expired message without retrying it",
  async (operation) => {
    const service = setup();
    const send = service[operation];
    send.mockRejectedValue(new GraffitiErrorNotFound("expired"));

    await service.inboxes[operation](endpoint, id, token);
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledExactlyOnceWith(endpoint, id, token);
  },
);

test("retries only transient failures without needing another read", async () => {
  const { inboxes, pin, unpin } = setup();
  pin
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockRejectedValueOnce(new GraffitiErrorNotFound("expired"))
    .mockRejectedValueOnce(new GraffitiErrorForbidden("denied"));
  unpin.mockRejectedValueOnce(new TypeError("lost response"));
  for (const name of ["retry", "gone", "denied", "saved"])
    await inboxes.pin(endpoint, name, token);
  await inboxes.unpin(endpoint, "remove", token);
  await vi.advanceTimersByTimeAsync(100);
  expect(pin).toHaveBeenCalledTimes(4);
  expect(unpin).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5000);
  expect(pin.mock.calls.map(([, id]) => id)).toEqual([
    "retry",
    "gone",
    "denied",
    "saved",
    "retry",
  ]);
  expect(unpin).toHaveBeenCalledTimes(2);
  await inboxes.pin(endpoint, "gone", token);
  await vi.advanceTimersByTimeAsync(5000);
  expect(pin).toHaveBeenCalledTimes(5);
});

test("an unpin supersedes a scheduled pin retry", async () => {
  const { inboxes, pin, unpin } = setup();
  pin.mockRejectedValueOnce(new TypeError("offline"));
  await inboxes.pin(endpoint, id, token);
  await vi.advanceTimersByTimeAsync(100);
  await inboxes.unpin(endpoint, id, token);
  await vi.advanceTimersByTimeAsync(5000);
  expect(pin).toHaveBeenCalledOnce();
  expect(unpin).toHaveBeenCalledExactlyOnceWith(endpoint, id, token);
});

test("a reload can resume pending changes only with the same endpoint and grant", async () => {
  const cache = mockCacheStorage();
  const old = setup();
  await old.inboxes.pin(endpoint, id, token);
  await old.inboxes.unpin(endpoint, "two", token);
  // Simulate closing this page before the network work starts.
  vi.clearAllTimers();
  vi.useRealTimers();
  const open = vi.mocked(globalThis.caches.open);
  for (const [name] of open.mock.calls) {
    expect(name).not.toContain(token);
    expect([...cache(name).entries.keys()].join()).not.toContain(token);
    expect(JSON.stringify(await cache(name).values())).not.toContain(token);
  }

  const reloaded = setup();
  const poll = async (ep: string, grant?: string) =>
    Array.fromAsync(
      reloaded.inboxes.query(ep, { channels: ["test"], schema: {} }, { token: grant }),
    );
  await Promise.all([
    poll(endpoint, "other"),
    poll(`${endpoint}/other`, token),
    poll(endpoint),
  ]);
  await poll(endpoint, token);
  await vi.waitFor(() => {
    expect(reloaded.pin).toHaveBeenCalledExactlyOnceWith(endpoint, id, token);
    expect(reloaded.unpin).toHaveBeenCalledExactlyOnceWith(endpoint, "two", token);
  });
  expect(old.pin).not.toHaveBeenCalled();
  expect(old.unpin).not.toHaveBeenCalled();
});

test.each(["match", "put"] as const)(
  "a failed cache %s still lets this tab deliver pin changes",
  async (operation) => {
    const cache = mockCacheStorage();
    const { inboxes, pin, unpin } = setup();
    vi.mocked(globalThis.caches.open).mockImplementation(async (name) => {
      const store = cache(name);
      store[operation].mockRejectedValue(new Error("Cache unavailable"));
      return store as unknown as Cache;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useRealTimers();
    await inboxes.pin(endpoint, id, token);
    await inboxes.unpin(endpoint, "other", token);
    await vi.waitFor(() => {
      expect(pin).toHaveBeenCalledExactlyOnceWith(endpoint, id, token);
      expect(unpin).toHaveBeenCalledExactlyOnceWith(endpoint, "other", token);
    });
  },
);

test("a failing batch cannot block later changes indefinitely", async () => {
  const { inboxes, pin, unpin } = setup();
  pin.mockRejectedValue(new TypeError("Pins unavailable"));
  for (let i = 0; i < 300; i++) await inboxes.pin(endpoint, String(i), token);
  await inboxes.unpin(endpoint, "later", token);

  await vi.advanceTimersByTimeAsync(10_000);
  expect(unpin).toHaveBeenCalledExactlyOnceWith(endpoint, "later", token);
});

test("a large offline backlog is sent in bounded batches", async () => {
  const { inboxes, pin } = setup();
  const offline = Promise.withResolvers<void>();
  pin.mockReturnValue(offline.promise);
  const size = 300;
  await Promise.all(
    Array.from({ length: size }, (_, i) => inboxes.pin(endpoint, String(i), token)),
  );
  await vi.advanceTimersByTimeAsync(100);
  expect(pin.mock.calls.length).toBeGreaterThan(1);
  expect(pin.mock.calls.length).toBeLessThan(size);
  offline.reject(new Error("offline"));
  await vi.advanceTimersByTimeAsync(100);
  expect(pin.mock.calls.length).toBeLessThan(size);
  pin.mockClear().mockResolvedValue();
  await vi.advanceTimersByTimeAsync(5000);
  expect(pin).toHaveBeenCalledTimes(size);
});
