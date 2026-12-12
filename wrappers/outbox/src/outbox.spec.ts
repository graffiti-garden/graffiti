import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  type GraffitiObjectBase,
  type GraffitiObjectStream,
} from "@graffiti-garden/api";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { GraffitiOutbox } from "./index";
import { OutboxStore } from "./store";
import { withLock } from "./cache";
import { mockCacheStorage } from "./test-utils";

const session = { actor: "did:local:writer" };
async function page(stream: GraffitiObjectStream<{}>) {
  const entries = [];
  while (true) {
    const next = await stream.next();
    if (next.done) return { entries, cursor: next.value.cursor };
    entries.push(next.value);
  }
}

describe("Outbox", () => {
  beforeEach(() => {
    mockCacheStorage();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setup(gracePeriod?: number) {
    const local = new GraffitiLocal({
      pouchDBOptions: { name: `graffitiDb-${crypto.randomUUID()}` },
      continueBuffer: 0,
    });
    const preparePost = vi.fn(local.preparePost);
    const postPrepared = vi.fn(local.postPrepared);
    const cacheName = crypto.randomUUID();
    const create = () =>
      new GraffitiOutbox({
        graffiti: local,
        gracePeriod,
        cacheName,
        preparePost,
        postPrepared,
      });
    return {
      local,
      preparePost,
      postPrepared,
      cacheName,
      create,
      graffiti: create(),
    };
  }

  async function observeUnload(local?: GraffitiLocal) {
    // Let Local initialize in Node before supplying just the browser events.
    if (local)
      await new Promise((resolve) =>
        local.sessionEvents.addEventListener("initialized", resolve, {
          once: true,
        }),
      );
    const target = new EventTarget();
    vi.stubGlobal("window", target);
    return () => {
      const event = new Event("beforeunload", { cancelable: true });
      Object.defineProperty(event, "returnValue", {
        value: "",
        writable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
  }

  function observeVisibility(hidden = false) {
    const document = Object.assign(new EventTarget(), { hidden });
    vi.stubGlobal("document", document);
    return (hidden: boolean) => {
      document.hidden = hidden;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  }

  test("visibility changes preserve each write's remaining grace and warning deadline", async () => {
    const hide = observeVisibility();
    const { graffiti, local, postPrepared } = setup();
    const warns = await observeUnload(local);
    const first = await graffiti.post({ value: { n: 1 }, channels: [] }, session);
    await vi.advanceTimersByTimeAsync(500);
    hide(true);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = await graffiti.post({ value: { n: 2 }, channels: [] }, session);
    local.sessionEvents.dispatchEvent(new CustomEvent("login", { detail: { session } }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postPrepared).not.toHaveBeenCalled();
    expect(warns()).toBe(false);

    hide(false);
    await vi.advanceTimersByTimeAsync(200);
    hide(true);
    await vi.advanceTimersByTimeAsync(60_000);
    hide(false);
    const secondDue = Date.now() + 800;
    await vi.advanceTimersByTimeAsync(299);
    expect(postPrepared).not.toHaveBeenCalled();
    expect(warns()).toBe(false);
    // The warning uses the same paused clock even before the timer can run.
    vi.setSystemTime(Date.now() + 1);
    expect(warns()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledOnce());
    await graffiti.flush(first.url, session);
    expect(warns()).toBe(false); // The second post still has grace remaining.
    await vi.advanceTimersByTimeAsync(secondDue - Date.now() - 1);
    expect(postPrepared).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(2));
    await graffiti.flush(second.url, session);
    expect(warns()).toBe(false);
  });

  test("a page opened hidden can flush or cancel without waiting for visibility", async () => {
    const hide = observeVisibility(true);
    const { graffiti, local, postPrepared, cacheName } = setup();
    const warns = await observeUnload(local);
    const first = await graffiti.post({ value: { n: 1 }, channels: [] }, session);
    const second = await graffiti.post({ value: { n: 2 }, channels: [] }, session);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postPrepared).not.toHaveBeenCalled();
    expect(warns()).toBe(false);
    await graffiti.delete(first, session);
    const upload = Promise.withResolvers<void>();
    postPrepared.mockImplementationOnce(async (...args) => {
      await upload.promise;
      await local.postPrepared(...args);
    });
    const flushing = graffiti.flush(second.url, session);
    expect(warns()).toBe(true);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledOnce());
    upload.resolve();
    await flushing;
    expect(warns()).toBe(false);
    expect(await new OutboxStore(cacheName).all()).toEqual([]);
    hide(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(postPrepared).toHaveBeenCalledOnce();
  });

  test("cursor-style post/delete stays bounded throughout a long hidden period", async () => {
    const hide = observeVisibility();
    const { graffiti, postPrepared, cacheName } = setup();
    const store = new OutboxStore(cacheName);
    let previous = await graffiti.post({ value: { x: 0 }, channels: ["game"] }, session);
    hide(true);
    for (let x = 1; x <= 64; x++) {
      // Sparse background execution: many days pass without consuming grace.
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      const next = await graffiti.post({ value: { x }, channels: ["game"] }, session);
      expect(await store.all()).toHaveLength(2);
      await graffiti.delete(previous, session);
      expect(await store.all()).toHaveLength(1);
      previous = next;
    }
    expect(postPrepared).not.toHaveBeenCalled();
    await graffiti.delete(previous, session);
    hide(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(postPrepared).not.toHaveBeenCalled();
    expect(await store.all()).toEqual([]);
  });

  test("a queued deletion resumes after its remaining grace", async () => {
    const hide = observeVisibility();
    const { graffiti, local } = setup();
    const object = await local.post({ value: {}, channels: [] }, session);
    const remove = vi.spyOn(local, "delete");
    await graffiti.delete(object, session);
    await vi.advanceTimersByTimeAsync(500);
    hide(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(remove).not.toHaveBeenCalled();
    hide(false);
    await vi.advanceTimersByTimeAsync(499);
    expect(remove).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    await graffiti.flush(object.url, session);
  });

  test("short-lived posts do not warn during preparation, grace, or cancellation", async () => {
    const { graffiti, local, preparePost, postPrepared } = setup();
    const warns = await observeUnload(local);
    expect(warns()).toBe(false);
    const preparation = Promise.withResolvers<void>();
    preparePost.mockImplementationOnce(async (...args) => {
      await preparation.promise;
      return local.preparePost(...args);
    });
    const posting = graffiti.post({ value: {}, channels: [] }, session);
    await vi.waitFor(() => expect(preparePost).toHaveBeenCalled());
    expect(warns()).toBe(false);
    preparation.resolve();
    const object = await posting;
    expect(warns()).toBe(false);
    const deleting = graffiti.delete(object, session);
    expect(warns()).toBe(false);
    await deleting;
    await vi.advanceTimersByTimeAsync(1000);
    expect(postPrepared).not.toHaveBeenCalled();
    expect(warns()).toBe(false);
  });

  test("warns after grace even if the publication timer has not run", async () => {
    const { graffiti, local, postPrepared } = setup();
    const warns = await observeUnload(local);
    const first = await graffiti.post({ value: {}, channels: [] }, session);
    const second = await graffiti.post({ value: {}, channels: [] }, session);
    vi.setSystemTime(Date.now() + 999);
    expect(warns()).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect(warns()).toBe(true);
    expect(postPrepared).not.toHaveBeenCalled();
    await graffiti.delete(first, session);
    expect(warns()).toBe(true);
    await graffiti.delete(second, session);
    expect(warns()).toBe(false);
  });

  test("flush warns immediately without making other posts in grace warn", async () => {
    const { graffiti, local, postPrepared } = setup();
    const warns = await observeUnload(local);
    const first = await graffiti.post({ value: {}, channels: [] }, session);
    const second = await graffiti.post({ value: {}, channels: [] }, session);
    const upload = Promise.withResolvers<void>();
    postPrepared.mockImplementationOnce(async (...args) => {
      await upload.promise;
      await local.postPrepared(...args);
    });
    const flushing = graffiti.flush(first.url, session);
    expect(warns()).toBe(true);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalled());
    expect(warns()).toBe(true);
    upload.resolve();
    await flushing;
    expect(warns()).toBe(false);
    await graffiti.delete(second, session);
  });

  test("failed preparation and failed explicit publication clear their warnings", async () => {
    const { graffiti, local, preparePost, postPrepared } = setup();
    const warns = await observeUnload(local);
    preparePost.mockRejectedValueOnce(new Error("Cannot prepare"));
    await expect(
      graffiti.post({ value: {}, channels: [] }, session),
    ).rejects.toThrow("Cannot prepare");
    expect(warns()).toBe(false);
    const object = await graffiti.post({ value: {}, channels: [] }, session);
    postPrepared.mockRejectedValueOnce(new Error("Offline"));
    await expect(graffiti.flush(object.url, session)).rejects.toThrow(
      "Offline",
    );
    expect(warns()).toBe(false);
  });

  test("a queued deletion warns after grace and during an explicit flush", async () => {
    const { graffiti, local } = setup();
    const warns = await observeUnload(local);
    const object = await local.post({ value: {}, channels: [] }, session);
    const deletion = Promise.withResolvers<void>();
    const deleteObject = local.delete.bind(local);
    const remove = vi
      .spyOn(local, "delete")
      .mockImplementation(async (...args) => {
        await deletion.promise;
        return deleteObject(...args);
      });
    await graffiti.delete(object, session);
    expect(remove).not.toHaveBeenCalled();
    expect(warns()).toBe(false);
    vi.setSystemTime(Date.now() + 1000);
    expect(warns()).toBe(true);
    const flushing = graffiti.flush(object.url, session);
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    expect(warns()).toBe(true);
    deletion.resolve();
    await flushing;
    expect(warns()).toBe(false);
  });

  test("defaults to one second, but flush publishes only its URL", async () => {
    const { graffiti, local, postPrepared } = setup();
    const first = await graffiti.post(
      { value: { n: 1 }, channels: [] },
      session,
    );
    const second = await graffiti.post(
      { value: { n: 2 }, channels: [] },
      session,
    );
    await expect(local.get(first, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    await graffiti.flush(first.url, session);
    expect(postPrepared).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(postPrepared).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(2));
    await graffiti.flush(second.url, session);
    expect(await local.get(second, {}, session)).toEqual(second);
  });

  test("a new wrapper reads cached objects and resumes their original deadlines on login", async () => {
    const { graffiti, local, postPrepared, create, cacheName } = setup(1000);
    let warns = await observeUnload(local);
    const object = await graffiti.post(
      { value: { x: 3 }, channels: ["game"] },
      session,
    );
    vi.clearAllTimers(); // The previous page has closed.
    await vi.advanceTimersByTimeAsync(800);
    warns = await observeUnload(); // A new page has no old warning listeners.
    const restored = create();
    expect(await restored.get(object, {}, session)).toEqual(object);
    expect(warns()).toBe(false);
    local.sessionEvents.dispatchEvent(
      new CustomEvent("login", { detail: { session } }),
    );
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    const due = (await new OutboxStore(cacheName).get(object.url))!.due;
    await vi.advanceTimersByTimeAsync(due - Date.now() - 1);
    expect(postPrepared).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(1));
    await restored.flush(object.url, session);
    expect(await local.get(object, {}, session)).toEqual(object);
  });

  test("canceling a queued post survives reopening and produces a discovery tombstone", async () => {
    const { graffiti, local, create, postPrepared } = setup();
    const object = await graffiti.post(
      { value: { x: 1 }, channels: ["game"] },
      session,
    );
    const initial = await page(graffiti.discover(["game"], {}, session));
    expect(initial.entries).toEqual([{ object }]);
    await create().delete(object, session);
    const restored = create();
    expect(
      (await page(restored.continueDiscover(initial.cursor, session))).entries,
    ).toEqual([{ object, tombstone: true }]);
    await restored.flush(object.url, session);
    expect(postPrepared).not.toHaveBeenCalled();
    await expect(local.get(object, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test.each([false, true])(
    "queued deletions hide objects locally and flush once across instances (private: %s)",
    async (privateObject) => {
      const { graffiti, local, create, cacheName } = setup();
      const other = { actor: "did:local:reader" };
      const object = await local.post({
        value: { text: "delete me" },
        channels: ["notes"],
        ...(privateObject ? { allowed: [other.actor] } : {}),
      }, session);
      const initial = await page(graffiti.discover(["notes"], {}, session));
      expect(initial.entries).toEqual([{ object }]);
      const remove = vi.spyOn(local, "delete");
      await expect(graffiti.delete(object, other)).rejects.toBeInstanceOf(GraffitiErrorForbidden);
      expect(await graffiti.delete(object.url, session)).toEqual(object);
      expect(remove).not.toHaveBeenCalled();
      expect(await local.get(object, {}, session)).toEqual(object);
      await expect(graffiti.get(object, {}, other)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      await expect(graffiti.delete(object, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);

      const updates = await page(graffiti.continueDiscover(initial.cursor, session));
      expect(updates.entries).toEqual([{ object, tombstone: true }]);
      const next = await page(graffiti.continueDiscover(updates.cursor, session));
      expect(next.entries).toEqual([]);
      const reopened = create();
      const fresh = await page(reopened.discover(["notes"], {}, session));
      expect(fresh.entries).toEqual([]); // No live object or initial tombstone.
      const options = { session, maxSize: 0 };
      const discover = vi.spyOn(local, "discover");
      const resume = vi.spyOn(local, "continueDiscover");
      expect((await page(reopened.discover(["notes"], {}, options))).entries).toEqual([]);
      expect((await page(reopened.continueDiscover(fresh.cursor, options))).entries).toEqual([]);
      expect(discover).toHaveBeenCalledWith(["notes"], {}, options);
      expect(resume).toHaveBeenCalledWith(expect.any(String), options);

      await Promise.all([
        graffiti.flush(object.url, session),
        reopened.flush(object.url, session),
      ]);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(await new OutboxStore(cacheName).all()).toEqual([]);
      await expect(local.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      expect((await page(graffiti.continueDiscover(next.cursor, session))).entries).toEqual([]);
    },
  );

  test("a failed background deletion retries after reopening without exposing the object", async () => {
    const { graffiti, local, create, cacheName } = setup();
    const object = await local.post({ value: {}, channels: ["notes"] }, session);
    const failure = new Error("Offline");
    const remove = vi.spyOn(local, "delete").mockRejectedValueOnce(failure);
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    await graffiti.delete(object, session);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(
      "Graffiti background publication failed", failure,
    ));
    expect(await local.get(object, {}, session)).toEqual(object);

    const retryAt = (await new OutboxStore(cacheName).get(object.url))!.retryAt!;
    vi.clearAllTimers(); // Close the page, preserving its cached write.
    const reopened = create();
    await expect(reopened.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect((await page(reopened.discover(["notes"], {}, session))).entries).toEqual([]);
    await vi.advanceTimersByTimeAsync(retryAt - Date.now() - 1);
    expect(remove).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    await reopened.flush(object.url, session);
    await expect(local.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(await new OutboxStore(cacheName).all()).toEqual([]);
  });

  test.each([false, true])("replaying a completed deletion clears the write (separate API bundle: %s)", async (separateBundle) => {
    const { graffiti, local, create, cacheName } = setup();
    const object = await local.post({ value: {}, channels: ["notes"] }, session);
    await graffiti.delete(object, session);
    // The server finished deleting, but the page closed before local cleanup.
    await local.delete(object, session);
    if (separateBundle) {
      // Independently bundled backends have their own error constructors.
      vi.spyOn(local, "delete").mockRejectedValueOnce(
        Object.assign(new Error("Already deleted"), { name: "GraffitiErrorNotFound" }),
      );
    }
    vi.clearAllTimers();
    const reopened = create();
    await reopened.flush(object.url, session);
    expect(await new OutboxStore(cacheName).all()).toEqual([]);
    await expect(reopened.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect((await page(reopened.discover(["notes"], {}, session))).entries).toEqual([]);
  });

  test.each(["deletion", "confirmation"] as const)(
    "an explicit %s failure restores the object and requires a new delete",
    async (stage) => {
      const { graffiti, local, create, cacheName } = setup();
      const object = await local.post({ value: {}, channels: ["notes"] }, session);
      const initial = await page(graffiti.discover(["notes"], {}, session));
      const remove = vi.spyOn(local, "delete");
      await graffiti.delete(object, session);
      const deleted = await page(graffiti.continueDiscover(initial.cursor, session));
      expect(deleted.entries).toEqual([{ object, tombstone: true }]);

      const failure = new Error("Offline");
      if (stage === "deletion") remove.mockRejectedValueOnce(failure);
      else {
        // A backend may accept a delete before its own flush reaches storage.
        remove.mockResolvedValueOnce(object);
        vi.spyOn(local, "flush").mockRejectedValueOnce(failure);
      }
      await expect(graffiti.flush(object.url, session)).rejects.toBe(failure);
      expect(await new OutboxStore(cacheName).all()).toEqual([]);
      expect(await graffiti.get(object, {}, session)).toEqual(object);
      const restored = await page(graffiti.continueDiscover(deleted.cursor, session));
      expect(restored.entries).toEqual([{ object }]);
      expect((await page(graffiti.continueDiscover(restored.cursor, session))).entries).toEqual([]);

      vi.clearAllTimers();
      const reopened = create();
      expect(await reopened.get(object, {}, session)).toEqual(object);
      await vi.advanceTimersByTimeAsync(10_000);
      await reopened.flush(object.url, session);
      expect(remove).toHaveBeenCalledTimes(1);
      await reopened.delete(object, session);
      await reopened.flush(object.url, session);
      expect(remove).toHaveBeenCalledTimes(2);
      await expect(local.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    },
  );

  test("publication acknowledges a discovered post without duplicating it", async () => {
    const { graffiti, create } = setup();
    const object = await graffiti.post({ value: {}, channels: ["game"] }, session);
    const initial = await page(graffiti.discover(["game"], {}, session));
    expect(initial.entries).toEqual([{ object }]);
    await graffiti.flush(object.url, session);
    const restored = create();
    const published = await page(restored.continueDiscover(initial.cursor, session));
    expect(published.entries).toEqual([]);
    await restored.delete(object, session);
    expect(
      (await page(restored.continueDiscover(published.cursor, session))).entries,
    ).toEqual([{ object, tombstone: true }]);
  });

  test("a bounded discovery keeps an oversized queued post out of its results and cursor", async () => {
    const { graffiti } = setup();
    const object = await graffiti.post({ value: {}, channels: ["game"], allowed: [] }, session);
    const options = { session, maxSize: 0 };
    const initial = await page(graffiti.discover(["game"], {}, options));
    expect(initial.entries).toEqual([]);
    expect(initial.cursor).not.toContain(object.url);
    await graffiti.flush(object.url, session);
    expect((await page(graffiti.continueDiscover(initial.cursor, options))).entries).toEqual([]);
  });

  test("posts published during discovery are not repeated by local replay or continuation", async () => {
    const { graffiti } = setup();
    const first = await graffiti.post({ value: { n: 1 }, channels: ["game"] }, session);
    const initial = graffiti.discover(["game"], {}, session);
    expect(await initial.next()).toMatchObject({ value: { object: first } });
    await graffiti.flush(first.url, session);
    const second = await graffiti.post({ value: { n: 2 }, channels: ["game"] }, session);
    await graffiti.flush(second.url, session);

    const remaining = await page(initial);
    expect(remaining.entries).toEqual([{ object: second }]);
    expect(
      (await page(graffiti.continueDiscover(remaining.cursor, session))).entries,
    ).toEqual([]);
  });

  test("two instances cannot publish the same queued object in parallel", async () => {
    const { graffiti, create, postPrepared } = setup();
    const object = await graffiti.post({ value: {}, channels: [] }, session);
    await Promise.all([
      graffiti.flush(object.url, session),
      create().flush(object.url, session),
    ]);
    expect(postPrepared).toHaveBeenCalledTimes(1);
  });

  test("lock deadlines cancel waiting work without interrupting the holder", async () => {
    const name = crypto.randomUUID();
    const acquired = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withLock(name, async () => {
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    try {
      expect(vi.getTimerCount()).toBe(0); // Acquired locks discard their deadline.
      const work = vi.fn(async () => {});
      const waiting = withLock(name, work);
      const rejected = expect(waiting).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(work).not.toHaveBeenCalled();
      expect((await navigator.locks.query()).held?.map((lock) => lock.name)).toContain(name);
    } finally {
      release.resolve();
      await holder;
    }
    await expect(withLock(name, async () => "released")).resolves.toBe("released");
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a background failure retries automatically at its saved deadline after reopening", async () => {
    const { graffiti, local, create, postPrepared, cacheName } = setup();
    let warns = await observeUnload(local);
    const object = await graffiti.post({ value: {}, channels: [] }, session);
    expect(warns()).toBe(false);
    const failure = new Error("Offline");
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    postPrepared.mockRejectedValueOnce(failure);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() =>
      expect(report).toHaveBeenCalledWith(
        "Graffiti background publication failed",
        failure,
      ),
    );
    expect(warns()).toBe(true);
    const retryAt = (await new OutboxStore(cacheName).get(object.url))!.retryAt!;
    vi.clearAllTimers(); // Close the original page before the retry.
    vi.setSystemTime(retryAt - 3000); // Reopen with three seconds left to wait.
    warns = await observeUnload();
    expect(warns()).toBe(false);
    const restored = create();
    await restored.get(object, {}, session);
    expect(warns()).toBe(true); // Retrying does not restart the grace period.
    await vi.advanceTimersByTimeAsync(2999);
    expect(postPrepared).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(2));
    await restored.flush(object.url, session);
    expect(warns()).toBe(false);
    expect(await local.get(object, {}, session)).toEqual(object);
    expect(postPrepared.mock.calls[1]).toEqual(postPrepared.mock.calls[0]);
  });

  test("background publication retries after timing out on another tab's lock", async () => {
    const { graffiti, local, postPrepared, cacheName } = setup();
    const object = await graffiti.post({ value: {}, channels: [] }, session);
    const acquired = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = new OutboxStore(cacheName).lock(object.url, async () => {
      acquired.resolve();
      await release.promise;
    });
    await acquired.promise;
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(async () => {
        expect((await navigator.locks.query()).pending).toContainEqual(
          expect.objectContaining({ name: `${cacheName}:write:${object.url}` }),
        );
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith(
        "Graffiti background publication failed",
        expect.objectContaining({ name: "TimeoutError" }),
      ));
    } finally {
      release.resolve();
      await holder;
    }
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(1));
    await graffiti.flush(object.url, session);
    expect(await local.get(object, {}, session)).toEqual(object);
  });

  test.each(["publication", "confirmation"] as const)(
    "an explicit %s failure discards the post across timers and refreshes, requiring a new post",
    async (stage) => {
      const { graffiti, local, create, postPrepared, cacheName } = setup();
      const partial = { value: { x: 1 }, channels: ["game"] };
      const object = await graffiti.post(partial, session);
      const initial = await page(graffiti.discover(["game"], {}, session));
      expect(initial.entries).toEqual([{ object }]);
      await create().get(object, {}, session); // Another tab has scheduled it too.
      const failure = new Error("Offline");
      // Model a backend that accepts the post but fails before storing it.
      if (stage === "confirmation") postPrepared.mockResolvedValueOnce();
      const attempt =
        stage === "publication" ? postPrepared : vi.spyOn(local, "flush");
      attempt.mockRejectedValueOnce(failure);
      await expect(graffiti.flush(object.url, session)).rejects.toBe(failure);
      expect(await new OutboxStore(cacheName).all()).toEqual([]);
      expect(
        (await page(graffiti.continueDiscover(initial.cursor, session))).entries,
      ).toEqual([{ object, tombstone: true }]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(postPrepared).toHaveBeenCalledTimes(1);

      vi.clearAllTimers(); // Close the previous pages, retaining Cache Storage.
      const restored = create();
      await expect(restored.get(object, {}, session)).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(postPrepared).toHaveBeenCalledTimes(1);

      await restored.flush(object.url, session);
      expect(postPrepared).toHaveBeenCalledTimes(1); // The failed write is gone.
      const retried = await restored.post(partial, session);
      expect(retried.url).not.toBe(object.url);
      await restored.flush(retried.url, session);
      expect(postPrepared).toHaveBeenCalledTimes(2);
      expect(await local.get(retried, {}, session)).toEqual(retried);
      expect(await new OutboxStore(cacheName).all()).toEqual([]);
    },
  );

  test("a pending post can be canceled after a background failure and refresh without republishing", async () => {
    const { graffiti, local, create, postPrepared, cacheName } = setup();
    const object = await graffiti.post({ value: {}, channels: ["game"] }, session);
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const remove = vi.spyOn(local, "delete");
    postPrepared.mockRejectedValueOnce(new Error("Offline"));
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(report).toHaveBeenCalled());

    vi.clearAllTimers(); // Close the page before its scheduled retry.
    const restored = create();
    expect(await restored.delete(object, session)).toEqual(object);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(postPrepared).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    expect(await new OutboxStore(cacheName).all()).toEqual([]);
    await expect(local.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  });

  test("a background job already waiting for the URL lock respects a failed explicit flush", async () => {
    const { graffiti, create, postPrepared, cacheName } = setup();
    const object = await graffiti.post({ value: {}, channels: [] }, session);
    await create().get(object, {}, session);
    const release = Promise.withResolvers<void>();
    const failure = new Error("Offline");
    postPrepared.mockImplementationOnce(async () => {
      await release.promise;
      throw failure;
    });
    const rejected = expect(graffiti.flush(object.url, session)).rejects.toBe(
      failure,
    );
    try {
      await vi.waitFor(() => expect(postPrepared).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(1000);
      // Ensure the other tab's timer has become a job waiting on this flush.
      await vi.waitFor(async () => {
        const { pending } = await navigator.locks.query();
        expect(pending?.map((lock) => lock.name)).toContain(
          `${cacheName}:write:${object.url}`,
        );
      });
    } finally {
      release.resolve();
    }
    await rejected;
    await new OutboxStore(cacheName).lock(object.url, async () => {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(postPrepared).toHaveBeenCalledTimes(1);
  });

  test("background uploads are bounded, while flush can confirm an unrelated URL immediately", async () => {
    const { graffiti, local, postPrepared } = setup();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    postPrepared.mockImplementation(async (...args) => {
      if (!("urgent" in args[0].object.value)) {
        peak = Math.max(peak, ++active);
        await release.promise;
        active--;
      }
      await local.postPrepared(...args);
    });
    const objects: GraffitiObjectBase[] = [];
    for (let n = 0; n < 7; n++) {
      objects.push(
        await graffiti.post({ value: { n }, channels: [] }, session),
      );
    }
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(4));
    try {
      const urgent = await graffiti.post(
        { value: { urgent: true }, channels: [] },
        session,
      );
      await graffiti.flush(urgent.url, session);
      expect(await local.get(urgent, {}, session)).toEqual(urgent);
      expect(peak).toBe(4);
    } finally {
      release.resolve();
    }
    await vi.waitFor(async () => {
      for (const object of objects)
        expect(await local.get(object, {}, session)).toEqual(object);
    });
    expect(peak).toBe(4);
  });

  test("deletion waits for an upload already in progress", async () => {
    const { graffiti, local, create, postPrepared } = setup();
    const object = await graffiti.post({ value: {}, channels: [] }, session);
    const upload = Promise.withResolvers<void>();
    postPrepared.mockImplementationOnce(async (...args) => {
      await upload.promise;
      await local.postPrepared(...args);
    });
    const flushing = graffiti.flush(object.url, session);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalled());
    const deleting = create().delete(object, session);
    upload.resolve();
    await Promise.all([flushing, deleting]);
    await expect(graffiti.get(object, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    expect(await local.get(object, {}, session)).toEqual(object);
    await graffiti.flush(object.url, session);
    await expect(local.get(object, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("canceling posts removes their waiting work while other uploads are stalled", async () => {
    const { graffiti, local, postPrepared, cacheName } = setup();
    const release = Promise.withResolvers<void>();
    postPrepared.mockImplementation(async (...args) => {
      await release.promise;
      await local.postPrepared(...args);
    });
    const objects: GraffitiObjectBase[] = [];
    for (let n = 0; n < 64; n++) {
      objects.push(await graffiti.post({ value: { n }, channels: [] }, session));
    }
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(4));
    try {
      for (const object of objects.slice(4)) await graffiti.delete(object, session);
    } finally {
      release.resolve();
    }
    const locks = vi.spyOn(OutboxStore.prototype, "lock");
    await vi.waitFor(async () => {
      expect(await new OutboxStore(cacheName).all()).toEqual([]);
    });
    await vi.advanceTimersByTimeAsync(1000);
    // There must not be a second queue of obsolete jobs to drain. Apart from
    // retaining memory, each one would acquire a lock and read Cache Storage.
    expect(locks).not.toHaveBeenCalled();
    expect(postPrepared).toHaveBeenCalledTimes(4);
  });

  test("credentials are not cached and another actor cannot interfere with a queued post", async () => {
    const { graffiti, cacheName, postPrepared } = setup();
    const credentials = { ...session, token: "secret" };
    const object = await graffiti.post(
      { value: {}, channels: [] },
      credentials,
    );
    await expect(
      graffiti.flush(object.url, { actor: "did:local:other" }),
    ).rejects.toBeInstanceOf(GraffitiErrorForbidden);
    expect(postPrepared).not.toHaveBeenCalled();
    const store = new OutboxStore(cacheName);
    expect(JSON.stringify(await store.all())).not.toContain("secret");
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(postPrepared).toHaveBeenCalledTimes(1));
    await graffiti.flush(object.url, credentials);
  });

  test("storage failures reject the post without publishing it", async () => {
    vi.spyOn(caches, "open").mockRejectedValue(
      new Error("Storage unavailable"),
    );
    const { graffiti, postPrepared } = setup();
    await expect(
      graffiti.post({ value: {}, channels: [] }, session),
    ).rejects.toThrow("Storage unavailable");
    expect(postPrepared).not.toHaveBeenCalled();
  });
});
