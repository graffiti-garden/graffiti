import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorTooLarge,
} from "@graffiti-garden/api";
import { mockCacheStorage } from "../../../0-shared/tests/mock-cache-storage.js";
import { decentralizedSharedInbox as shared } from "../../../1-services/src/common/custom/tests/environment.js";
import { Protocol } from "../../index.js";
import { OUTBOX_VERSION, OutboxStore } from "../../src/outbox/store.js";
import { collectDiscovery } from "../announcements/discovery-fixture.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";

const { sessions } = useProtocolTestEnvironment();

beforeEach(() => {
  mockCacheStorage();
});
afterEach(() => vi.unstubAllGlobals());

const draft = () => ({ value: { text: "hello" }, channels: [crypto.randomUUID()] });

// A second device sees the same servers but has no access to this outbox.
function otherDevice() {
  const storage = globalThis.caches;
  vi.stubGlobal("caches", undefined);
  try {
    return createGraffiti();
  } finally {
    vi.stubGlobal("caches", storage);
  }
}

async function setup(gracePeriod = 60_000) {
  const client = () =>
    new Protocol({
      defaultInboxEndpoints: [shared],
      gracePeriod,
    });
  const store = await OutboxStore.open();
  if (!store.persistent) throw new Error("Test storage is unavailable");
  const waitForRetry = (url: string) =>
    vi.waitFor(
      async () => {
        expect((await store.get(url))?.retryAt).toBeDefined();
      },
      { timeout: 4000 },
    );
  return { author: sessions[0], writer: client(), client, store, waitForRetry };
}

function pauseUpload(writer: Protocol) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const put = writer.buckets.put.bind(writer.buckets);
  vi.spyOn(writer.buckets, "put").mockImplementationOnce(async (...args) => {
    started.resolve();
    await gate.promise;
    await put(...args);
  });
  return { started: started.promise, resume: gate.resolve };
}

test("the default client saves locally and starts delivery without a grace period", async () => {
  const author = sessions[0];
  const client = new Protocol({ defaultInboxEndpoints: [shared] });
  const store = await OutboxStore.open();
  const upload = pauseUpload(client);
  const object = await client.post(draft(), author);
  try {
    expect((await store.get(object.url))?.due).toBeLessThanOrEqual(Date.now());
    await upload.started;
    expect(await createGraffiti().get(object, {}, author)).toEqual(object);
  } finally {
    upload.resume();
    await client.flush(object.url, author);
  }
  expect(await otherDevice().get(object, {}, author)).toEqual(object);
});

test.each(["cache unavailable", "locks unavailable", "storage denied"])(
  "without persistent storage, post and delete await delivery (%s)",
  async (reason) => {
    if (reason === "cache unavailable") vi.stubGlobal("caches", undefined);
    else if (reason === "locks unavailable") vi.stubGlobal("navigator", {});
    else
      vi.stubGlobal("caches", {
        open: async () => {
          throw new DOMException("Denied", "SecurityError");
        },
      });

    const writer = new Protocol({ defaultInboxEndpoints: [shared] });
    const author = sessions[0];
    const put = vi.spyOn(writer.buckets, "put");
    const remove = vi.spyOn(writer.buckets, "delete");
    const object = await writer.post(draft(), author);
    expect(put).toHaveBeenCalledOnce();
    const reader = createGraffiti();
    expect(await reader.get(object, {}, author)).toEqual(object);
    expect(await writer.delete(object, author)).toEqual(object);
    expect(remove).toHaveBeenCalledOnce();
    await writer.flush(object.url, author);
    await expect(
      reader.get(object, {}, { session: author, refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  },
);

test("losing the outbox alone expires only cursors that depend on a local change", async () => {
  const { writer, author } = await setup();
  const unrelated = await collectDiscovery(writer.discover([crypto.randomUUID()], {}));
  const post = await writer.post(draft(), author);
  const related = await collectDiscovery(writer.discover(post.channels, {}));
  expect(related.entries).toEqual([{ object: post }]);

  // Keep the inbox's own history, which a continuation independently needs.
  const other = otherDevice();
  expect((await other.continueDiscover(unrelated.cursor).next()).done).toBe(true);
  await expect(
    other.continueDiscover(related.cursor).next(),
  ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  await writer.delete(post, author);
});

test("after losing all browser storage, a fresh discovery recovers published posts", async () => {
  const { writer, author } = await setup();
  const post = await writer.post(draft(), author);
  await writer.flush(post.url, author);
  const { entries, cursor } = await collectDiscovery(writer.discover(post.channels, {}));
  expect(entries).toEqual([{ object: post }]);

  vi.stubGlobal("caches", undefined);
  const other = createGraffiti();
  // This device has no pending work for the URL.
  await other.flush(post.url, author);
  await expect(other.continueDiscover(cursor).next()).rejects.toBeInstanceOf(
    GraffitiErrorCursorExpired,
  );
  expect(await Array.fromAsync(other.discover(post.channels, {}))).toEqual([
    { object: post },
  ]);
});

test("continuing discovery cannot resurrect a delivered post deleted on another device", async () => {
  const { writer, author } = await setup();
  const object = draft();
  const first = await collectDiscovery(writer.discover(object.channels, {}));
  const post = await writer.post(object, author);
  await writer.flush(post.url, author);
  await otherDevice().delete(post, author);

  const { entries } = await collectDiscovery(writer.continueDiscover(first.cursor));
  for (const entry of entries) expect(entry).toMatchObject({ tombstone: true });
});

test("an object seen while pending can be retracted after deletion on another device", async () => {
  const { writer, author } = await setup();
  const post = await writer.post(draft(), author);
  const first = await collectDiscovery(writer.discover(post.channels, {}));
  expect(first.entries).toEqual([{ object: post }]);
  await writer.flush(post.url, author);
  await otherDevice().delete(post, author);
  try {
    const next = await collectDiscovery(writer.continueDiscover(first.cursor));
    expect(next.entries).toContainEqual({ object: post, tombstone: true });
  } catch (error) {
    if (!(error instanceof GraffitiErrorCursorExpired)) throw error;
  }
});

test("a post delivered just after the inbox poll can be confirmed on the next poll", async () => {
  const { writer, author } = await setup();
  const post = await writer.post(draft(), author);
  const first = await collectDiscovery(writer.discover(post.channels, {}));
  expect(first.entries).toEqual([{ object: post }]);

  // The inbox has already answered, but we haven't saved the cursor yet.
  const query = writer.inboxes.query.bind(writer.inboxes);
  vi.spyOn(writer.inboxes, "query").mockImplementationOnce(async function* (...args) {
    const end = yield* query(...args);
    await writer.flush(post.url, author);
    return end;
  });
  const next = await collectDiscovery(writer.continueDiscover(first.cursor));
  expect(next.entries).toEqual([]);
  const confirmed = await collectDiscovery(writer.continueDiscover(next.cursor));
  expect(confirmed.entries).toEqual([]);
});

test("a failed inbox poll can still confirm a pending post on the next poll", async () => {
  const { writer, author } = await setup();
  const post = await writer.post(draft(), author);
  const first = await collectDiscovery(writer.discover(post.channels, {}));
  expect(first.entries).toEqual([{ object: post }]);
  await writer.flush(post.url, author);

  const offline = new Error("Inbox offline");
  vi.spyOn(writer.inboxes, "query").mockImplementationOnce(() => {
    throw offline;
  });
  const next = await collectDiscovery(writer.continueDiscover(first.cursor));
  expect(next.entries).toEqual([{ error: offline, origin: shared }]);
  const confirmed = await collectDiscovery(writer.continueDiscover(next.cursor));
  expect(confirmed.entries).toEqual([]);
});

test("a local post is visible across tabs and can be cancelled without sending it", async () => {
  const { author, writer, client } = await setup();
  const put = vi.spyOn(writer.buckets, "put");
  const send = vi.spyOn(writer.inboxes, "send");
  const post = await writer.post(draft(), author);
  const other = client();
  expect(await other.get(post, {}, author)).toEqual(post);
  const initial = await collectDiscovery(writer.discover(post.channels, {}, author));
  expect(initial.entries).toEqual([{ object: post }]);

  await other.delete(post, author);
  await writer.flush(post.url, author);
  expect(put).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  const changes = writer.continueDiscover(initial.cursor, author);
  expect(await Array.fromAsync(changes)).toEqual([{ object: post, tombstone: true }]);
});

test("discovery skips unrelated uploads without reading their bodies", async () => {
  const caches = mockCacheStorage();
  const { writer, author } = await setup();
  // Restoring a login also reads pending uploads. Finish that before measuring discovery.
  await new Promise<void>((resolve) =>
    writer.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }),
  );
  const { match } = caches(`graffiti-decentralized-outbox-v${OUTBOX_VERSION}:writes`);
  const post = await writer.post(
    { channels: ["📷\n%"], value: { file: new Blob([new Uint8Array(100_000)]) } },
    author,
  );
  match.mockClear();
  expect(await Array.fromAsync(writer.discover(["other"], {}))).toEqual([]);
  expect(match).toHaveBeenCalled();
  for (const response of await Promise.all(match.mock.results.map((r) => r.value)))
    expect(response?.bodyUsed).toBe(false);

  const stream = writer.discover(post.channels, {}, { maxSize: Infinity });
  expect(await Array.fromAsync(stream)).toMatchObject([{ object: { url: post.url } }]);
  await writer.delete(post, author);
});

test("cancelling a large post expires only cursors that showed it", async () => {
  const { writer, author, store } = await setup();
  const other = await writer.post(draft(), author);
  const photo = await writer.post(
    { ...draft(), value: { image: new Blob([new Uint8Array(64 * 1024)]) } },
    author,
  );
  const options = { maxSize: Infinity, refresh: false };
  const seen = writer.discover(photo.channels, {}, options);
  expect((await seen.next()).value).toMatchObject({ object: { url: photo.url } });
  const unrelated = await collectDiscovery(writer.discover(other.channels, {}, options));
  expect(unrelated.entries).toEqual([{ object: other }]);

  // Cancel after discovery returned the photo but before it returned its cursor.
  const { sequence } = await store.read();
  await writer.delete(photo, author);
  const { entries } = await store.read(sequence);
  expect(entries.map(({ object }) => object)).toEqual([{ url: photo.url }]);
  const end = await seen.next();
  if (!end.done) throw new Error("Expected a cursor");
  await expect(
    collectDiscovery(writer.continueDiscover(end.value.cursor, options)),
  ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  const next = await collectDiscovery(writer.continueDiscover(unrelated.cursor, options));
  expect(next.entries).toEqual([]);

  await writer.delete(other, author);
  const cancelled = await collectDiscovery(writer.continueDiscover(next.cursor, options));
  expect(cancelled.entries).toEqual([{ object: other, tombstone: true }]);
});

test("a large deletion expires only searches that could have shown the post", async () => {
  const { writer, author, store } = await setup();
  const photo = await writer.post(
    {
      ...draft(),
      value: { image: new Blob([new Uint8Array(64 * 1024)]) },
      allowed: [],
    },
    author,
  );
  await writer.flush(photo.url, author);

  const options = { session: author, maxSize: Infinity, refresh: false };
  const seen = await collectDiscovery(writer.discover(photo.channels, {}, options));
  const unrelated = await collectDiscovery(
    writer.discover([crypto.randomUUID()], {}, options),
  );
  const guest = await collectDiscovery(
    writer.discover(photo.channels, {}, { maxSize: Infinity }),
  );
  expect(seen.entries).toHaveLength(1);
  expect(guest.entries).toEqual([]);

  const { sequence } = await store.read();
  await writer.delete(photo, author);
  await writer.flush(photo.url, author);
  const { entries } = await store.read(sequence);
  const { value, ...metadata } = photo;
  expect(entries.map(({ object }) => object)).toEqual([metadata]);

  await expect(
    collectDiscovery(writer.continueDiscover(seen.cursor, options)),
  ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  const other = await collectDiscovery(writer.continueDiscover(unrelated.cursor, options));
  expect(other.entries).toEqual([]);
  const anonymous = await collectDiscovery(
    writer.continueDiscover(guest.cursor, { maxSize: Infinity, refresh: false }),
  );
  expect(anonymous.entries).toEqual([]);
});

test("the grace period delays new posts but lets deletions through", async () => {
  const { writer, author } = await setup(60_000);
  const reader = otherDevice();
  const read = (url: string) => reader.get(url, {}, { session: author, refresh: true });

  const published = await writer.post(draft(), author);
  await writer.flush(published.url, author);
  expect(await read(published.url)).toEqual(published);

  const pending = await writer.post(draft(), author);
  try {
    await writer.delete(published, author);
    await vi.waitFor(
      () => expect(read(published.url)).rejects.toBeInstanceOf(GraffitiErrorNotFound),
      { timeout: 4000 },
    );
    await expect(read(pending.url)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  } finally {
    await writer.delete(pending, author);
  }
});

test("a failed local save cannot start publication", async () => {
  const { writer, author } = await setup(0);
  const save = vi
    .spyOn(OutboxStore.prototype, "put")
    .mockRejectedValueOnce(new Error("No space"));
  onTestFinished(() => save.mockRestore());
  const put = vi.spyOn(writer.buckets, "put");
  await expect(writer.post(draft(), author)).rejects.toThrow("No space");
  expect(put).not.toHaveBeenCalled();
});

test("if saving upload progress fails, flush rolls back before announcing", async () => {
  const { writer, author, store } = await setup();
  const post = await writer.post(draft(), author);
  const checkpoint = vi
    .spyOn(OutboxStore.prototype, "update")
    .mockRejectedValueOnce(new Error("No space"));
  onTestFinished(() => checkpoint.mockRestore());
  const send = vi.spyOn(writer.inboxes, "send");
  const remove = vi.spyOn(writer.buckets, "delete");
  await expect(writer.flush(post.url, author)).rejects.toThrow("No space");
  expect(send).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
  await writer.flush(post.url, author);
  expect(await otherDevice().get(post, {}, author)).toEqual(post);
  expect(await store.get(post.url)).toBeUndefined();
});

test("a delete in another tab waits for an in-flight post, then removes it", async () => {
  const { writer, author, client } = await setup();
  const upload = pauseUpload(writer);
  const post = await writer.post(draft(), author);
  const other = client();
  const publishing = writer.flush(post.url, author);
  await upload.started;
  const deleting = other.delete(post, author);
  upload.resume();
  await publishing;
  expect(await deleting).toEqual(post);
  await other.flush(post.url, author);
  await expect(
    createGraffiti().get(post, {}, { session: author, refresh: true }),
  ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
});

test("two simultaneous flushes publish once and wait for the bucket", async () => {
  const { author, writer, client } = await setup();
  const upload = pauseUpload(writer);
  const other = client();
  const secondPut = vi.spyOn(other.buckets, "put");
  const send = vi.spyOn(writer.inboxes, "send");
  const post = await writer.post(draft(), author);
  const first = writer.flush(post.url, author);
  await upload.started;
  const second = other.flush(post.url, author);
  expect(send).not.toHaveBeenCalled();
  upload.resume();
  await Promise.all([first, second]);
  expect(secondPut).not.toHaveBeenCalled();
  expect(await createGraffiti().get(post, {}, author)).toEqual(post);
});

test("reopening a client resumes overdue writes without a read or an explicit flush", async () => {
  const { author, writer, client, store } = await setup();
  const post = await writer.post(draft(), author);
  const pending = await store.get(post.url);
  if (!pending) throw new Error("Missing post");
  await store.update({ ...pending, due: 0 });
  client();
  await vi.waitFor(async () => expect(await store.get(post.url)).toBeUndefined(), {
    timeout: 4000,
  });
  expect(await createGraffiti().get(post, {}, author)).toEqual(post);
});

test.each(["background", "flush"])(
  "the outbox stops retrying an oversized upload (%s)",
  async (delivery) => {
    const { author, writer, client, store } = await setup(
      delivery === "background" ? 0 : 60_000,
    );
    const error = new GraffitiErrorTooLarge("Record exceeds bucket limit");
    const put = vi.spyOn(writer.buckets, "put").mockRejectedValue(error);
    const send = vi.spyOn(writer.inboxes, "send");
    const post = await writer.post(draft(), author);

    if (delivery === "flush") {
      await expect(writer.flush(post.url, author)).rejects.toBeInstanceOf(
        GraffitiErrorTooLarge,
      );
    }
    await vi.waitFor(async () => expect(await store.get(post.url)).toBeUndefined());
    const next = client();
    const retry = vi.spyOn(next.buckets, "put");
    await expect(next.flush(post.url, author)).rejects.toBeInstanceOf(
      GraffitiErrorTooLarge,
    );
    expect(retry).not.toHaveBeenCalled();
    await expect(next.get(post, {}, author)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    expect(await store.deadlines()).toEqual([]);
    expect(put).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  },
);

test("a lost PUT reply retries under the same key", async () => {
  const { writer, client, author, waitForRetry } = await setup(0);
  const put = writer.buckets.put.bind(writer.buckets);
  const first = vi
    .spyOn(writer.buckets, "put")
    .mockImplementationOnce(async (...args) => {
      await put(...args);
      throw new Error("Lost reply");
    });
  const post = await writer.post(draft(), author);
  await waitForRetry(post.url);
  const next = client();
  const retry = vi.spyOn(next.buckets, "put");
  await next.flush(post.url, author);
  expect(retry.mock.calls).toEqual(first.mock.calls);
  expect(await createGraffiti().get(post, {}, author)).toEqual(post);
});

test.each(["retry", "cancel", "deleted elsewhere"])(
  "after publication succeeds but removing the queued entry fails, %s",
  async (action) => {
    const { writer, client, author, waitForRetry } = await setup(0);
    const remove = vi
      .spyOn(OutboxStore.prototype, "remove")
      .mockRejectedValueOnce(new Error("Page closed"));
    onTestFinished(() => remove.mockRestore());
    const post = await writer.post(draft(), author);
    await waitForRetry(post.url);
    const remote = otherDevice();
    expect(await remote.get(post, {}, author)).toEqual(post);
    const next = client();
    const put = vi.spyOn(next.buckets, "put");
    const send = vi.spyOn(next.inboxes, "send");
    if (action === "deleted elsewhere") {
      await remote.delete(post, author);
      await remote.flush(post.url, author);
      await expect(next.flush(post.url, author)).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
    } else {
      if (action === "cancel") await next.delete(post, author);
      await next.flush(post.url, author);
    }
    expect(put).not.toHaveBeenCalled();
    if (action === "retry") expect(send).not.toHaveBeenCalled();
    const read = remote.get(post, {}, { refresh: true, session: author });
    if (action === "retry") await expect(read).resolves.toEqual(post);
    else await expect(read).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  },
);

test.each(["present", "missing"])(
  "cancel an upload missing from the author's inbox (key %s)",
  async (state) => {
    const { writer, client, author, waitForRetry } = await setup(0);
    const put = vi.spyOn(writer.buckets, "put");
    vi.spyOn(writer.inboxes, "send").mockRejectedValueOnce(
      new GraffitiErrorNotFound("Author inbox offline"),
    );
    const post = await writer.post(draft(), author);
    await waitForRetry(post.url);
    const [serviceEndpoint, key, , token] = put.mock.calls[0];
    if (state === "missing") await writer.buckets.delete(serviceEndpoint, key, token);
    const next = client();
    const has = vi.spyOn(next.buckets, "has");
    const remove = vi.spyOn(next.buckets, "delete");
    await next.delete(post, author);
    await next.flush(post.url, author);
    expect(has).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(serviceEndpoint, key, token);
    expect(await writer.buckets.has(serviceEndpoint, key)).toBe(false);
  },
);

test("a lost DELETE reply still lets the next tab send a deletion hint", async () => {
  const { writer, client, author, waitForRetry } = await setup(0);
  const reader = otherDevice();
  const post = await reader.post(draft(), author);
  await reader.flush(post.url, author);
  const { entries, cursor } = await collectDiscovery(reader.discover(post.channels, {}));
  expect(entries).toEqual([{ object: post }]);
  const remove = writer.buckets.delete.bind(writer.buckets);
  vi.spyOn(writer.buckets, "delete").mockImplementationOnce(async (...args) => {
    await remove(...args);
    throw new Error("Lost reply");
  });
  await writer.delete(post, author);
  await waitForRetry(post.url);
  await client().flush(post.url, author);
  const rows = await Array.fromAsync(reader.continueDiscover(cursor));
  expect(rows).toContainEqual({ object: post, tombstone: true });
});

test.each([false, true])(
  "delete can withdraw an unconfirmed post after a failed flush (shared inbox accepted: %s)",
  async (accepted) => {
    const { author, writer, store } = await setup();
    const send = writer.inboxes.send.bind(writer.inboxes);
    const attempts = vi
      .spyOn(writer.inboxes, "send")
      .mockImplementation(async (...args) => {
        if (args[0] !== shared) return send(...args);
        if (accepted) await send(...args);
        throw new Error("Lost reply");
      });
    const post = await writer.post(draft(), author);
    await expect(writer.flush(post.url, author)).rejects.toThrow("Lost reply");
    expect(await store.deadlines()).toEqual([]);
    expect(attempts).toHaveBeenCalledTimes(2);

    // A lost reply doesn't tell us whether the shared inbox received the post.
    const other = otherDevice();
    expect(await other.get(post, {}, author)).toEqual(post);
    const publicRead = other.get(post, {}, { refresh: true });
    if (accepted) await expect(publicRead).resolves.toMatchObject({ url: post.url });
    else await expect(publicRead).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    attempts.mockRestore();
    expect(await writer.delete(post, author)).toEqual(post);
    await writer.flush(post.url, author);
    await expect(
      other.get(post, {}, { session: author, refresh: true }),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  },
);

test("a failed retry leaves a delivered post in discovery", async () => {
  const { writer, client, author, waitForRetry } = await setup(0);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const send = writer.inboxes.send.bind(writer.inboxes);
  vi.spyOn(writer.inboxes, "send").mockImplementation(async (...args) => {
    if (args[0] !== shared) return send(...args);
    started.resolve();
    await gate.promise;
    await send(...args);
    throw new Error("Lost reply");
  });
  const post = await writer.post(draft(), author);
  await started.promise;
  const unrelated = await collectDiscovery(writer.discover([crypto.randomUUID()], {}));
  const feed = await collectDiscovery(writer.discover(post.channels, {}));
  gate.resolve();
  expect(feed.entries).toEqual([{ object: post }]);
  expect(unrelated.entries).toEqual([]);
  await waitForRetry(post.url);
  const next = client();
  vi.spyOn(next.inboxes, "send").mockRejectedValueOnce(new Error("Offline"));
  await expect(next.flush(post.url, author)).rejects.toThrow("Offline");
  expect(await Array.fromAsync(writer.continueDiscover(feed.cursor))).toEqual([]);
  expect(await Array.fromAsync(writer.continueDiscover(unrelated.cursor))).toEqual([]);
  expect(
    await createGraffiti().get(post, {}, { refresh: true, session: author }),
  ).toEqual(post);
});

test("a filtered discovery receives a post and its deletion after separate outages", async () => {
  const { writer, author, client, waitForRetry } = await setup(0);
  const recipient = sessions[1];
  const reader = otherDevice();
  const inbox = writer.sessions.resolveSession(recipient).personalInbox.serviceEndpoint;
  const send = writer.inboxes.send.bind(writer.inboxes);
  vi.spyOn(writer.inboxes, "send").mockImplementation(async (...args) => {
    if (args[0] === inbox) throw new Error("Recipient offline");
    return send(...args);
  });

  const object = { ...draft(), allowed: [recipient.actor] };
  const schema = { properties: { value: { const: object.value } } } as const;
  const first = await collectDiscovery(
    reader.discover(object.channels, schema, recipient),
  );
  const post = await writer.post(object, author);

  const recover = async (cursor: string) => {
    await waitForRetry(post.url);
    const missed = await collectDiscovery(reader.continueDiscover(cursor, recipient));
    expect(missed.entries).toEqual([]);

    // Reopen the outbox and retry only the missed message.
    const resumed = client();
    const attempts = vi.spyOn(resumed.inboxes, "send");
    const put = vi.spyOn(resumed.buckets, "put");
    const remove = vi.spyOn(resumed.buckets, "delete");
    await resumed.flush(post.url, author);
    expect(attempts.mock.calls.map(([endpoint]) => endpoint)).toEqual([inbox]);
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    return collectDiscovery(reader.continueDiscover(missed.cursor, recipient));
  };
  const posted = await recover(first.cursor);
  expect(posted.entries).toEqual([{ object: post }]);
  await writer.delete(post, author);
  const deleted = await recover(posted.cursor);
  expect(deleted.entries).toEqual([{ object: post, tombstone: true }]);
});

test.each(["post", "delete"])(
  "after a failed %s, flush retries only the shared inbox that didn't confirm",
  async (operation) => {
    const { author, writer, store } = await setup();
    const session = writer.sessions.resolveSession(author);
    const offline = "https://offline.test/inbox";
    const other = { ...session.sharedInboxes[0], serviceEndpoint: offline };
    vi.spyOn(writer.sessions, "resolveSession").mockReturnValue({
      ...session,
      sharedInboxes: [...session.sharedInboxes, other],
    });
    // The second inbox is reachable for the original post in the delete case.
    let available = operation === "delete";
    const send = writer.inboxes.send.bind(writer.inboxes);
    const sent = vi
      .spyOn(writer.inboxes, "send")
      .mockImplementation(async (...args) => {
        if (args[0] !== offline) return send(...args);
        if (!available) throw new Error("Second inbox offline");
        return "accepted";
      });
    const query = writer.inboxes.query.bind(writer.inboxes);
    vi.spyOn(writer.inboxes, "query").mockImplementation((endpoint, ...args) =>
      endpoint === offline
        ? (async function* () {
            return { cursor: "empty" };
          })()
        : query(endpoint, ...args),
    );

    const post = await writer.post(draft(), author);
    if (operation === "delete") {
      await writer.flush(post.url, author);
      sent.mockClear();
      available = false;
      await writer.delete(post, author);
    }
    await expect(writer.flush(post.url, author)).rejects.toThrow(
      "Second inbox offline",
    );
    expect(sent.mock.calls.map(([endpoint]) => endpoint)).toContain(shared);
    expect(await store.deadlines()).toEqual([]);
    available = true;
    sent.mockClear();
    await writer.flush(post.url, author);
    expect(sent.mock.calls.map(([endpoint]) => endpoint)).toEqual([offline]);
    expect(await store.get(post.url)).toBeUndefined();
    await writer.flush(post.url, author);
    expect(sent).toHaveBeenCalledOnce();
  },
);

test.each(["recovered", "last attempt fails", "failed flush", "deleted elsewhere"])(
  "a queued post after a failed recipient lookup (%s)",
  async (outcome) => {
    const { writer, author, store, client, waitForRetry } = await setup(0);
    const recipient = sessions[1];
    const resolve = writer.dids.resolve.bind(writer.dids);
    vi.spyOn(writer.dids, "resolve").mockImplementation(async (actor) => {
      if (actor === recipient.actor) throw new Error("DID unavailable");
      return resolve(actor);
    });
    const post = await writer.post({ ...draft(), allowed: [recipient.actor] }, author);
    await waitForRetry(post.url);
    if (outcome === "failed flush") {
      await expect(writer.flush(post.url, author)).rejects.toThrow("DID unavailable");
      expect(await store.deadlines()).toEqual([]);
    }
    if (outcome === "deleted elsewhere") await otherDevice().delete(post, author);
    if (outcome === "last attempt fails") {
      const pending = await store.get(post.url);
      if (!pending) throw new Error("Missing pending post");
      await store.update({ ...pending, announcementFailures: 33 });
    }

    // Reopen the app after more than a day. Time away costs no attempts.
    const now = Date.now;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => now() + 25 * 60 * 60 * 1000);
    onTestFinished(() => clock.mockRestore());
    const next = client();
    const retry = vi.spyOn(next.inboxes, "send");
    const put = vi.spyOn(next.buckets, "put");
    if (outcome === "last attempt fails") {
      retry.mockRejectedValueOnce(new Error("Recipient offline"));
      await vi.waitFor(
        async () => expect((await store.get(post.url))?.paused).toBe(true),
        { timeout: 4000 },
      );
      expect(retry).toHaveBeenCalledOnce();
      retry.mockClear();
    }
    if (outcome === "failed flush" || outcome === "last attempt fails") {
      expect(await store.deadlines()).toEqual([]);
      expect(retry).not.toHaveBeenCalled();
      await next.flush(post.url, author);
    }

    await vi.waitFor(async () => expect(await store.get(post.url)).toBeUndefined(), {
      timeout: 4000,
    });
    expect(put).not.toHaveBeenCalled();
    if (outcome === "deleted elsewhere") {
      expect(retry).not.toHaveBeenCalled();
      await expect(next.flush(post.url, author)).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      return;
    }
    const inbox = next.sessions.resolveSession(recipient).personalInbox.serviceEndpoint;
    expect(retry.mock.calls.map(([endpoint]) => endpoint)).toEqual([inbox]);
    expect(await otherDevice().get(post, {}, recipient)).toMatchObject({
      url: post.url,
      value: post.value,
    });
  },
);

test("knowing the actor ID alone cannot read or cancel a private pending post", async () => {
  const { writer, author, client } = await setup();
  const post = await writer.post({ ...draft(), allowed: [] }, author);
  const other = client();
  await expect(other.flush(post.url, sessions[1])).rejects.toBeInstanceOf(
    GraffitiErrorForbidden,
  );
  vi.spyOn(other.sessions, "resolveSession").mockImplementation(() => {
    throw new Error("Not logged in");
  });
  await expect(other.get(post, {}, author)).rejects.toThrow("Not logged in");
  await expect(other.discover(post.channels, {}, author).next()).rejects.toThrow(
    "Not logged in",
  );
  await expect(other.delete(post, author)).rejects.toThrow("Not logged in");
  await expect(other.flush(post.url, author)).rejects.toThrow("Not logged in");
  expect(await writer.get(post, {}, author)).toEqual(post);
});

test("cancelling after a crash between upload and saving progress removes the upload", async () => {
  const { writer, author, store } = await setup();
  const object = await writer.post(draft(), author);
  mockCacheStorage();
  const recovered = await OutboxStore.open();
  if (!recovered.persistent) throw new Error("expected store");
  const save = writer.buckets.put.bind(writer.buckets);
  const put = vi
    .spyOn(writer.buckets, "put")
    .mockImplementationOnce(async (...args) => {
      await save(...args);
      // Snapshot just the durable state after the server received the bytes.
      // Use a second store to isolate it from the original tab's catch handlers.
      const saved = await store.get(object.url);
      if (!saved) throw new Error("expected pending write");
      await recovered.update(saved);
      throw new Error("Simulated interruption");
    });
  await expect(writer.flush(object.url, author)).rejects.toThrow(
    "Simulated interruption",
  );
  const [bucket, key] = put.mock.calls[0];
  const other = new Protocol({ defaultInboxEndpoints: [shared], gracePeriod: 60_000 });
  expect(await other.buckets.has(bucket, key)).toBe(true);
  expect(await other.delete(object, author)).toEqual(object);
  await other.flush(object.url, author);
  expect(await recovered.get(object.url)).toBeUndefined();
  expect(await other.buckets.has(bucket, key)).toBe(false);
});

test("flush requires the author's deletion hint even when the author is on the allowed list", async () => {
  const { author, writer } = await setup();
  const recipient = sessions[1];
  const post = await writer.post(
    { ...draft(), allowed: [author.actor, recipient.actor] },
    author,
  );
  await writer.flush(post.url, author);

  const authorInbox = writer.sessions.resolveSession(author).personalInbox;
  const recipientInbox = writer.sessions.resolveSession(recipient).personalInbox;
  const send = writer.inboxes.send.bind(writer.inboxes);
  const attempts = vi
    .spyOn(writer.inboxes, "send")
    .mockImplementation(async (endpoint, ...args) => {
      if (endpoint === authorInbox.serviceEndpoint) throw new Error("Author offline");
      return send(endpoint, ...args);
    });

  await writer.delete(post, author);
  await expect(writer.flush(post.url, author)).rejects.toThrow("Author offline");
  expect(attempts.mock.calls.map(([endpoint]) => endpoint)).toEqual([
    authorInbox.serviceEndpoint,
    recipientInbox.serviceEndpoint,
  ]);
});
