import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { decode } from "@ipld/dag-cbor";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Inboxes } from "../index.js";
import { Inboxes as InboxService } from "../../index.js";
import { cborResponse, inboxUrl } from "./inbox-page.js";

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  const requests = () => fetch.mock.calls.map(([url, init]) => ({
    url,
    authorization: new Headers(init!.headers).get("Authorization"),
    ids: decode<{ ids: string[] }>(init!.body as Uint8Array).ids,
  }));
  return { inbox: new Inboxes(), fetch, requests };
}

describe("Cloudflare pin batching", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("background delivery batches sequential requests and skips replays", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { inbox, requests } = setup();
    const service = new InboxService(inbox);
    const ids = Array.from({ length: 12 }, (_, i) => String(i));
    const apply = async (change: "pin" | "unpin") => {
      for (const id of ids) await service[change](inboxUrl, id, "token");
    };

    await apply("pin");
    expect(requests()).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(requests()).toEqual([
      { url: `${inboxUrl}/pin`, authorization: "Bearer token", ids },
    ]);

    await apply("pin");
    await vi.advanceTimersByTimeAsync(200);
    expect(requests()).toHaveLength(1);
    await apply("unpin");
    expect(requests()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(requests()).toHaveLength(2);
    expect(requests()[1]).toEqual({
      url: `${inboxUrl}/unpin`, authorization: "Bearer token", ids,
    });
  });

  test.each(["pin", "unpin"] as const)(
    "%s flushes 100 IDs immediately and the remainder on a zero-delay timer",
    async (operation) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { inbox, fetch, requests } = setup();
      const ids = Array.from({ length: 100 }, (_, i) => String(i));
      const apply = (id: string) => inbox[operation](inboxUrl, id, "token");
      const pending = ids.map(apply);
      expect(fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      pending.push(apply("100"));
      await Promise.resolve();
      pending.push(apply("101"));
      expect(fetch).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(requests().map(request => request.ids)).toEqual([ids, ["100", "101"]]);
      await Promise.all(pending);
    },
  );

  test("shares duplicate requests and rejects only the missing ID's callers", async () => {
    const { inbox, fetch, requests } = setup();
    fetch.mockImplementation(async (_, init) => {
      const { ids } = decode<{ ids: string[] }>(init!.body as Uint8Array);
      return ids.includes("gone")
        ? new Response("Message not found", { status: 404 })
        : new Response(null, { status: 204 });
    });
    await Promise.all([
      expect(inbox.pin(inboxUrl, "gone", "token")).rejects.toBeInstanceOf(GraffitiErrorNotFound),
      inbox.pin(inboxUrl, "kept", "token"),
      expect(inbox.pin(inboxUrl, "gone", "token")).rejects.toBeInstanceOf(GraffitiErrorNotFound),
      inbox.pin(inboxUrl, "kept", "token"),
    ]);
    expect(requests().map(request => request.ids)).toEqual([
      ["gone", "kept"], ["gone"], ["kept"],
    ]);
  });

  test("separates endpoints, credentials and operations", async () => {
    const { inbox, requests } = setup();
    const other = `${inboxUrl}-other`;
    await Promise.all([
      inbox.pin(inboxUrl, "a", "one"),
      inbox.pin(inboxUrl, "a", "two"),
      inbox.pin(other, "a", "one"),
      inbox.unpin(inboxUrl, "b", "one"),
      inbox.pin(inboxUrl, "c", "one"),
    ]);
    expect(requests()).toEqual([
      { url: `${inboxUrl}/pin`, authorization: "Bearer one", ids: ["a", "c"] },
      { url: `${inboxUrl}/pin`, authorization: "Bearer two", ids: ["a"] },
      { url: `${other}/pin`, authorization: "Bearer one", ids: ["a"] },
      { url: `${inboxUrl}/unpin`, authorization: "Bearer one", ids: ["b"] },
    ]);
  });

  test("the latest pin request wins even while an earlier one is in flight", async () => {
    const { inbox, fetch, requests } = setup();
    const service = new InboxService(inbox);
    const delayed = Promise.withResolvers<Response>();
    fetch.mockImplementationOnce(() => delayed.promise);
    await service.pin(inboxUrl, "a", "token");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await service.unpin(inboxUrl, "a", "token");
    await service.pin(inboxUrl, "a", "token");
    delayed.resolve(new Response(null, { status: 204 }));
    await service.pin(inboxUrl, "b", "token");
    // Once the next batch has gone out, only the final state of "a" matters.
    await vi.waitFor(() => expect(requests().some((req) => req.ids.includes("b"))).toBe(true));
    const last = requests().findLast((req) => req.ids.includes("a"));
    expect(last?.url).toBe(inboxUrl + "/pin");
  });

  test("splits by encoded body size and isolates invalid IDs", async () => {
    const { inbox, fetch, requests } = setup();
    const long = "β".repeat(9000);
    await Promise.all([
      inbox.pin(inboxUrl, long, "token"),
      expect(inbox.pin(inboxUrl, "", "token")).rejects.toBeInstanceOf(TypeError),
      expect(inbox.pin(inboxUrl, long + long, "token")).rejects.toBeInstanceOf(GraffitiErrorTooLarge),
      inbox.pin(inboxUrl, long + "2", "token"),
      inbox.pin(inboxUrl, "short", "token"),
    ]);
    expect(requests().map(request => request.ids)).toEqual([[long], [long + "2", "short"]]);
    for (const [, init] of fetch.mock.calls)
      expect((init!.body as Uint8Array).byteLength).toBeLessThanOrEqual(32 * 1024);
  });

  test("transport and invalid responses fail the batch without marking messages missing", async () => {
    const { inbox, fetch } = setup();
    fetch.mockRejectedValueOnce(new TypeError("Offline"))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(cborResponse({ missing: ["unrequested"] }));
    const apply = () => ["a", "b"].map(id => inbox.pin(inboxUrl, id, "token"));
    for (const message of ["Offline", "endpoint not found", "Unexpected inbox pin response"]) {
      const results = await Promise.allSettled(apply());
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected") {
          expect(result.reason.message).toContain(message);
          expect(result.reason).not.toBeInstanceOf(GraffitiErrorNotFound);
        }
      }
    }
    await Promise.all(apply());
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});
