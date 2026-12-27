import { afterEach, expect, test, vi } from "vitest";
import type { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { localGraffiti } from "../test/graffiti-local.js";
import { GraffitiErrorCursorExpired, GraffitiErrorNotFound, type GraffitiObjectBase } from "@graffiti-garden/api";
import { graffitiToCBOR, cloneGraffitiData } from "@graffiti-garden/api/utilities";
import { decode } from "@ipld/dag-cbor";

const factory = vi.hoisted(() => vi.fn());
vi.mock("@trystero-p2p/nostr", async original => ({
  ...await original<typeof import("@trystero-p2p/nostr")>(), joinRoom: factory,
}));
import { GraffitiRealtime } from "./index.js";
import type { Change } from "./channel.js";

type Handler = (...args: any[]) => any;
function transport() {
  let onJoin: Handler, onLeave: Handler, onMessage: Handler;
  const identity = { request: vi.fn(async (_sub: { proofs: string[]; maxSize: number | null }) => null), onRequest: vi.fn() };
  type Message = (Change | { object?: undefined; url: string; actor: string; size: number; tombstone?: true })
    & { recipient: string | null };
  const changes = { send: vi.fn(async (_data: Message, _options: { target: string }) => {}),
    onMessage: (fn: Handler) => { onMessage = fn; } };
  const body = { request: vi.fn(), onRequest: vi.fn() };
  return {
    identity, changes, body, bindings: [] as string[], maxSize: 32768 as number | null,
    makeAction: (name: string) => name === "body" ? body : name === "subscribe" ? identity : {
      ...changes,
      send: (bytes: Uint8Array, options: { target: string }) => changes.send(decode<Message>(bytes), options),
    },
    getSelf: async () => ({ peerId: "self", userId: "self-key" }),
    onPeerJoin: (fn: Handler) => { onJoin = fn; },
    onPeerLeave: (fn: Handler) => { onLeave = fn; }, onError: vi.fn(), leave: vi.fn(async () => {}),
    async subscribe(maxSize: number | null) {
      this.maxSize = maxSize;
      await identity.onRequest.mock.calls[0][0]({ proofs: this.bindings, maxSize }, { peerId: "peer" });
    },
    async connect() {
      onJoin({ peerId: "peer", userId: "key" });
      // The remote endpoint retries a failed identity request, like Trystero's caller.
      try { await this.subscribe(this.maxSize); }
      catch { await new Promise(resolve => setTimeout(resolve, 1000));
        await this.subscribe(this.maxSize); }
      await vi.waitFor(() => expect(identity.request).toHaveBeenCalled());
    },
    disconnect: () => onLeave({ peerId: "peer" }),
    receive: async (change: any, recipient: string | null = change.object?.allowed ? "did:example:alice" : null) => {
      const bytes = await graffitiToCBOR(cloneGraffitiData({ ...change, recipient }));
      await onMessage(bytes, { peerId: "peer" });
    },
  };
}

// Make the storage leg due without expiring the short live history under test.
function storageDue(cursor: string) {
  return JSON.stringify({ ...JSON.parse(cursor), storageRead: Date.now() - 20_000 });
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); factory.mockReset();
});

async function setup(active = true) {
  const { graffiti: local, dispose } = await localGraffiti();
  const raw = transport();
  factory.mockReturnValue(raw);
  vi.stubGlobal("RTCPeerConnection", class {});
  const graffiti = new GraffitiRealtime(local);
  const session = { actor: "did:example:alice" };
  const peer = { actor: "did:example:bob" };
  const initial = graffiti.discover(["game"], {}, session);
  const end = await initial.next();
  if (!end.done) throw new Error("Expected an empty initial discovery");
  const polling = active ? await graffiti.continueDiscover(end.value.cursor, session).next() : end;
  if (!polling.done) throw new Error("Expected an empty continuation");
  const binding = await local.post({ value: {
    protocol: "graffiti-wrapper-realtime/v4", channel: "game", peerId: "peer", userId: "key",
  }, channels: [] }, peer);
  raw.bindings = [binding.url];
  if (active) await raw.connect();
  cleanups.push(async () => {
    await graffiti.close();
    await dispose();
  });
  return { graffiti, local, raw, session, peer, binding, cursor: polling.value.cursor };
}

test("a new peer receives future changes without replaying recent writes", async () => {
  const { graffiti, local, raw, session } = await setup();
  raw.disconnect();
  await graffiti.post({ value: { x: 1 }, channels: ["game"] }, session);
  const discover = vi.spyOn(local, "discover");
  raw.identity.request.mockClear();
  await raw.connect();
  expect(raw.changes.send).not.toHaveBeenCalled();
  expect(discover).not.toHaveBeenCalled();
  const next = await graffiti.post({ value: { x: 2 }, channels: ["game"] }, session);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.map(([change]) => change.object?.url)).toEqual([next.url]));
});

test("an already connected peer recovers from a failed identity lookup", async () => {
  const { graffiti, local, raw, session, peer } = await setup();
  const get = vi.spyOn(local, "get").mockRejectedValueOnce(new GraffitiErrorCursorExpired("Cache out of sync"));
  await raw.connect();
  expect(get).toHaveBeenCalledTimes(2);
  const object = { url: "test:after-recovery", actor: peer.actor, channels: ["game"], value: { x: 1 } };
  await raw.receive({ object });
  expect(await graffiti.get(object, {}, session)).toMatchObject({ value: { x: 1 } });
});

test("identity retries coalesce actor changes made during a pending request", async () => {
  const { graffiti, local, raw, session } = await setup();
  const pending = Promise.withResolvers<null>();
  raw.identity.request.mockClear();
  raw.identity.request.mockImplementationOnce(() => pending.promise);
  try {
    await raw.connect();
    const carol = { actor: "did:example:carol" };
    for await (const _ of graffiti.discover(["game"], {}, carol)) {}
    local.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail: { actor: session.actor } }));
    pending.reject(new Error("Temporary verification failure"));
    await vi.waitFor(async () => {
      expect(raw.identity.request).toHaveBeenCalledTimes(2);
      const urls = raw.identity.request.mock.calls[1][0].proofs;
      expect(urls).toHaveLength(1);
      expect((await local.get(urls[0], {})).actor).toBe(carol.actor);
    }, { timeout: 3000 });
  } finally { pending.resolve(null); }
});

test("repeated activity shares one actor proof and cleans it up on close", async () => {
  const { graffiti, local, raw, session, cursor } = await setup(false);
  const published = Promise.withResolvers<void>();
  const flush = vi.spyOn(local, "flush").mockImplementationOnce(() => published.promise);
  const post = vi.spyOn(local, "post");
  try {
    await graffiti.continueDiscover(cursor, session).next();
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    const connecting = raw.connect();
    await graffiti.discover(["game"], {}, session).next();
    expect(post).toHaveBeenCalledTimes(1);
    published.resolve();
    await connecting;
    const binding = await post.mock.results[0].value;
    await graffiti.close();
    await expect(local.get(binding.url, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  } finally { published.resolve(); }
});

test("identity publication can be retried without keeping failed records", async () => {
  const { graffiti, local, session, cursor } = await setup(false);
  const failure = new Error("Storage temporarily unavailable");
  vi.spyOn(local, "flush").mockRejectedValueOnce(failure);
  const post = vi.spyOn(local, "post");
  const discovery = graffiti.continueDiscover(cursor, session);
  await expect(discovery.next()).resolves.toMatchObject({ value: { error: failure } });
  await discovery.return({ cursor: "" });
  const failed = await post.mock.results[0].value;
  await expect(local.get(failed, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  for await (const _ of graffiti.discover(["game"], {}, session)) {}
  expect(post).toHaveBeenCalledTimes(2);
});

test("room setup failure is reported without rejecting the underlying write", async () => {
  const { graffiti, local, session } = await setup(false);
  const failure = new Error("Could not initialize transport");
  factory.mockImplementation(() => { throw failure; });
  const object = await graffiti.post({ value: { x: 1 }, channels: ["game"] }, session);
  expect(await local.get(object, {}, session)).toMatchObject({ value: { x: 1 } });
  const entries = [];
  for await (const entry of graffiti.discover(["game"], {}, session)) entries.push(entry);
  expect(entries).toContainEqual({ error: failure, origin: "graffiti:realtime" });
});

test("server options reach Trystero, while omitted options keep its defaults", async () => {
  const { graffiti, local } = await setup();
  expect(factory.mock.calls[0][0]).toMatchObject({ relayConfig: undefined, rtcConfig: undefined });
  await graffiti.close();
  const options = {
    relayUrls: ["wss://relay.example.test"],
    iceServers: [{ urls: "turn:turn.example.test", username: "user", credential: "test" }],
  };
  const custom = new GraffitiRealtime(local, options);
  cleanups.unshift(() => custom.close());
  for await (const _ of custom.discover(["game"], {})) {}
  for await (const _ of custom.discover(["game"], {})) {}
  expect(factory).toHaveBeenCalledTimes(2); // Default room, then the custom room.
  expect(factory.mock.calls[1][0]).toMatchObject({
    relayConfig: { urls: options.relayUrls }, rtcConfig: { iceServers: options.iceServers },
  });
});


test("discovers authenticated live objects absent from storage and preserves deletions", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  const object: GraffitiObjectBase = {
    url: "test:live-position", actor: peer.actor, channels: ["game", "hidden"],
    allowed: [session.actor], value: { x: 12, y: 3 },
  };
  await raw.receive({ object });
  await expect(local.get(object.url, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect((await graffiti.get(object.url, {}, session)).channels).toEqual([]);
  const next = graffiti.continueDiscover(cursor, { session, refresh: true });
  expect((await next.next()).value).toMatchObject({ object: { value: { x: 12 }, channels: ["game"] } });
  const end = await next.next();
  if (!end.done) throw new Error("Expected the next cursor");
  await raw.receive({ object, tombstone: true });
  await raw.receive({ object }); // A late initial snapshot must not revive it.
  await expect(graffiti.get(object.url, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  const deleted = graffiti.continueDiscover(end.value.cursor, session);
  expect((await deleted.next()).value).toMatchObject({ tombstone: true });
  await deleted.return({ cursor: "" });
});

test("rejects forged actors and sends only the peer's allowed and channel view", async () => {
  const { graffiti, raw, session, peer } = await setup();
  await raw.receive({ object: { url: "test:forged", actor: session.actor, channels: ["game"], value: {} } });
  await expect(graffiti.get("test:forged", {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  const object = await graffiti.post({ value: { hello: true }, channels: ["game"], allowed: [peer.actor, "did:example:carol"] }, session);
  await vi.waitFor(() => expect(raw.changes.send).toHaveBeenCalled());
  const sent = raw.changes.send.mock.calls.map(([change]) => change);
  expect(sent.find(change => change.object?.url === object.url)?.object?.allowed).toEqual([peer.actor]);
  raw.changes.send.mockClear();
  const secret = await graffiti.post({ value: { secret: true }, channels: ["game"], allowed: [] }, session);
  expect(raw.changes.send.mock.calls.some(([change]) => change.object?.url === secret.url)).toBe(false);
});

test("shares channel views without exposing unrequested channels", async () => {
  const { graffiti, raw, session, peer, binding } = await setup();
  const other = transport();
  factory.mockReturnValueOnce(other);
  for await (const _ of graffiti.discover(["other"], {}, session)) { /* Open the second channel. */ }
  for await (const _ of graffiti.discover(["other"], {}, session)) { /* Frequent reads activate it. */ }
  const otherBinding = await graffiti.post({ value: { ...binding.value, channel: "other" }, channels: [] }, peer);
  other.bindings = [otherBinding.url];
  await other.connect();
  const object = { url: "test:both-channels", actor: peer.actor, channels: ["game"], value: { x: 1 } };
  await raw.receive({ object });
  await other.receive({ object: { ...object, channels: ["other"] } });
  const one = [];
  for await (const result of graffiti.discover(["game"], {}, session)) one.push(result);
  expect(one).toEqual([{ object }]);
  const both = [];
  for await (const result of graffiti.discover(["game", "other"], {}, session)) both.push(result);
  expect(both).toEqual([{ object: { ...object, channels: ["game", "other"] } }]);
  await raw.receive({ object, tombstone: true });
  await expect(graffiti.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
});

test("a peer can reveal one channel before storage supplies the other queried channel", async () => {
  const { graffiti, local, raw, session, peer } = await setup();
  const object = await local.post({
    channels: ["game", "other", "hidden"], allowed: [session.actor, "did:example:carol"], value: {},
  }, peer);
  const partial = { ...object, channels: ["game"], allowed: [session.actor] };
  await raw.receive({ object: partial });
  const query = ["game", "other"];
  const page = graffiti.discover(query, {}, session);
  expect((await page.next()).value).toEqual({ object: partial });
  expect((await page.next()).value).toEqual({ object: { ...partial, channels: query } });
  expect((await page.next()).done).toBe(true);

  // Each observation is filtered against its own visible channel list.
  const one = graffiti.discover(query, { properties: { channels: { maxItems: 1 } } }, session);
  expect((await one.next()).value).toEqual({ object: partial });
  expect((await one.next()).done).toBe(true);
});

test("local writes reach masked public and full author views without sharing the returned object", async () => {
  const { graffiti, local, session } = await setup();
  const object = await graffiti.post({ value: { x: 1 }, channels: ["game", "hidden"] }, session);
  Object.assign(object.value, { x: 2 });
  const get = vi.spyOn(local, "get");
  expect(await graffiti.get(object, {}, session)).toMatchObject({ value: { x: 1 }, channels: ["game", "hidden"] });
  expect(await graffiti.get(object, {})).toMatchObject({ value: { x: 1 }, channels: [] });
  expect(get).not.toHaveBeenCalled();
});

test("live discovery advances while persistent discovery is waiting", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  const release = Promise.withResolvers<void>();
  vi.spyOn(local, "discover").mockImplementationOnce(async function* () {
    await release.promise;
    return { cursor: "next-storage-page" };
  });
  const stream = graffiti.discover(["game"], {}, { session, refresh: true });
  const next = stream.next();
  try {
    const object = { url: "test:during-poll", actor: peer.actor, channels: ["game"], value: { x: 1 } };
    raw.body.request.mockResolvedValue(await graffitiToCBOR({ ...object, channels: [] }));
    await raw.receive({ url: object.url, actor: peer.actor, size: await graffiti.sizeOf(object) });
    await expect(next).resolves.toMatchObject({ value: { object: { url: "test:during-poll" } } });
    // Keep delivering live changes while this single storage request waits.
    for (let frame = 0; frame < 100; frame++) {
      const next = stream.next();
      await raw.receive({ object: { url: `test:waiting-${frame}`, actor: peer.actor, channels: ["game"], value: { frame } } });
      await expect(next).resolves.toMatchObject({ value: { object: { value: { frame } } } });
    }
    release.resolve();
    await expect(stream.next()).resolves.toMatchObject({ done: true, value: expect.objectContaining({ cursor: expect.any(String) }) });
  } finally { release.resolve(); await stream.return({ cursor: "" }); }
});

test("breaking after a live result does not wait for the prefetched storage read", async () => {
  const { graffiti, local, raw, peer, session } = await setup();
  const release = Promise.withResolvers<void>();
  vi.spyOn(local, "discover").mockImplementationOnce(async function* () {
    await release.promise;
    return { cursor: "done" };
  });
  await raw.receive({ object: { actor: peer.actor, url: "test:live", channels: ["game"], value: {} } });
  const page = graffiti.discover(["game"], {}, session);
  expect((await page.next()).done).toBe(false);
  const closed = vi.fn();
  const closing = page.return({ cursor: "" }).then(closed);
  try {
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(Reflect.get(graffiti, "connections").get("game").pending).toBe(0);
  } finally { release.resolve(); await closing; }
});

test("continuous polling needs no caller delay, even when storage returns immediately", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  const read = vi.spyOn(local, "continueDiscover");
  const object = { url: "test:unthrottled-poll", actor: peer.actor, channels: ["game"], value: { x: 1 } };
  await raw.receive({ object });
  let nextCursor = cursor, polls = 0, received = false;
  const until = Date.now() + 250;
  // The cap also makes a regression fail instead of starving the test runner.
  while (Date.now() < until && polls < 100) {
    const stream = graffiti.continueDiscover(nextCursor, { session, refresh: true });
    while (true) {
      const next = await stream.next();
      if (next.done) { nextCursor = next.value.cursor; break; }
      if (!next.value.error && next.value.object.url === object.url) received = true;
    }
    polls++;
  }
  expect(received).toBe(true);
  expect(read).not.toHaveBeenCalled();
  expect(polls).toBeLessThanOrEqual(10);
});

test("active realtime waits twenty seconds for storage while delivering live changes", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  let now = JSON.parse(cursor).storageRead;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const read = vi.spyOn(local, "continueDiscover");
  const stream = graffiti.continueDiscover(cursor, session);
  try {
    for (const elapsed of [0, 19_999]) {
      now = JSON.parse(cursor).storageRead + elapsed;
      const next = stream.next();
      await raw.receive({ object: { url: `test:live-${elapsed}`, actor: peer.actor, channels: ["game"], value: { elapsed } } });
      await expect(next).resolves.toMatchObject({ value: { object: { value: { elapsed } } } });
      expect(read).not.toHaveBeenCalled();
    }
    now++;
    const next = stream.next();
    await raw.receive({ object: { url: "test:at-deadline", actor: peer.actor, channels: ["game"], value: {} } });
    await next;
    const end = await stream.next();
    expect(end.done).toBe(true);
    if (!end.done) throw new Error("Expected a live page");
    for await (const _ of graffiti.continueDiscover(end.value.cursor, session)) {}
    expect(read).toHaveBeenCalledOnce();
  } finally { await stream.return({ cursor: "" }); }
});

test("slow storage polling depends on realtime activity, not peer count", async () => {
  const { graffiti, local, raw, session, cursor } = await setup();
  const read = vi.spyOn(local, "continueDiscover");
  raw.disconnect();
  const end = await graffiti.continueDiscover(cursor, session).next();
  expect(end.done).toBe(true);
  expect(read).not.toHaveBeenCalled();
  await graffiti.close();
  if (!end.done) throw new Error("Expected a paced live page");
  for await (const _ of graffiti.continueDiscover(end.value.cursor, session)) {}
  expect(read).toHaveBeenCalledOnce();
});


test("a deletion learned from storage invalidates the live cache", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  const object = await local.post({ value: { x: 1 }, channels: ["game"] }, peer);
  await raw.receive({ object });
  await local.delete(object, peer);
  for await (const result of graffiti.continueDiscover(storageDue(cursor), session)) {
    if (result.error) throw result.error;
  }
  await raw.receive({ object });
  await expect(graffiti.get(object.url, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
});

test("a public storage deletion also invalidates the author's cached copy", async () => {
  const { graffiti, local, session } = await setup();
  const first = await graffiti.discover(["game"], {}).next();
  if (!first.done) throw new Error("Expected an empty page");
  const object = await graffiti.post({ value: {}, channels: ["game", "hidden"] }, session);
  await local.delete(object, session); // A deletion outside this wrapper.
  const changes = [];
  for await (const entry of graffiti.continueDiscover(storageDue(first.value.cursor))) changes.push(entry);
  expect(changes.at(-1)).toMatchObject({ tombstone: true, object: { url: object.url, channels: ["game"] } });
  await expect(graffiti.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(graffiti.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
});

test("an explicit refresh checks storage despite an ephemeral tombstone", async () => {
  const { graffiti, local, raw, session, peer } = await setup();
  const object = await local.post({ value: { x: 1 }, channels: ["game"] }, peer);
  await raw.receive({ object, tombstone: true });
  await expect(graffiti.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect(await graffiti.get(object, {}, { session, refresh: true })).toMatchObject({ value: { x: 1 } });
});

test("media stays in the underlying implementation even with connected peers", async () => {
  const { graffiti, local, session } = await setup();
  const post = vi.spyOn(local, "postMedia");
  const get = vi.spyOn(local, "getMedia");
  const remove = vi.spyOn(local, "deleteMedia");
  const input = { data: new Blob(["hello"], { type: "text/plain" }) };
  const url = await graffiti.postMedia(input, session);
  const accept = { types: ["text/*"], maxBytes: 5 };
  const options = { session, refresh: true };
  expect(await (await graffiti.getMedia(url, accept, options)).data.text()).toBe("hello");
  await graffiti.deleteMedia(url, session);
  expect(post).toHaveBeenCalledWith(input, session);
  expect(get).toHaveBeenCalledWith(url, accept, options);
  expect(remove).toHaveBeenCalledWith(url, session);
});

test("one-off and infrequent discovery keep storage cursors without opening rooms", async () => {
  const { graffiti, local, session, cursor } = await setup(false);
  expect(factory).not.toHaveBeenCalled();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  const object = await local.post({ value: { note: "durable" }, channels: ["game"] }, session);
  const entries = [];
  for await (const entry of graffiti.continueDiscover(cursor, session)) entries.push(entry);
  expect(entries).toEqual([{ object }]);
  expect(factory).not.toHaveBeenCalled();
});

test("autopoll activates after a slow discovery completes", async () => {
  const { graffiti, local, session } = await setup(false);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const discover = local.discover.bind(local);
  vi.spyOn(local, "discover").mockImplementationOnce(async function* (...args) {
    started.resolve();
    await release.promise;
    return yield* discover(...args);
  });
  const first = graffiti.discover(["slow"], {}, session);
  expect(factory).not.toHaveBeenCalled();
  const pending = first.next();
  await started.promise;
  try {
    now += 4000;
    // Activity elsewhere runs idle cleanup while the first page is waiting.
    for await (const _ of graffiti.discover(["other"], {}, session)) {}
  } finally { release.resolve(); }
  const end = await pending;
  if (!end.done) throw new Error("Expected an empty page");
  expect(factory).not.toHaveBeenCalled();
  now += 10;
  await graffiti.continueDiscover(end.value.cursor, session).next();
  expect(factory).toHaveBeenCalledOnce();
});

test("overlapping discoveries activate even when their starts are far apart", async () => {
  const { graffiti, local, session } = await setup(false);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const discover = local.discover.bind(local);
  vi.spyOn(local, "discover").mockImplementationOnce(async function* (...args) {
    started.resolve();
    await release.promise;
    return yield* discover(...args);
  });
  const first = graffiti.discover(["slow"], {}, session).next();
  await started.promise;
  try {
    now += 6000;
    await graffiti.discover(["slow"], {}, session).next();
    expect(factory).toHaveBeenCalledOnce();
  } finally { release.resolve(); await first; }
});

// Delay acknowledgments while keeping the real Local implementation underneath.
function delayWrites(local: GraffitiLocal, delay: () => void | Promise<void>) {
  const post = local.post.bind(local);
  const remove = local.delete.bind(local);
  vi.spyOn(local, "post").mockImplementation(async (...args) => {
    await delay();
    return post(...args);
  });
  vi.spyOn(local, "delete").mockImplementation(async (...args) => {
    await delay();
    return remove(...args);
  });
}

test.each(["post", "delete"])("sequential slow %s calls use the gap after completion", async kind => {
  const { graffiti, local, session } = await setup(false);
  const first = await local.post({ value: {}, channels: ["writes"] }, session);
  const second = await local.post({ value: {}, channels: ["writes"] }, session);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  delayWrites(local, () => { now += 4000; });
  const write = (object: typeof first) => kind === "post"
    ? graffiti.post({ value: {}, channels: ["writes"] }, session)
    : graffiti.delete(object.url, session);
  await write(first);
  expect(factory).not.toHaveBeenCalled();
  now += 10;
  await write(second);
  expect(factory).toHaveBeenCalledOnce();
});

test.each(["post", "delete"])("overlapping %s calls retain only known channels", async kind => {
  const { graffiti, local, session } = await setup(false);
  const first = await local.post({ value: {}, channels: ["writes"] }, session);
  const second = await local.post({ value: {}, channels: ["writes"] }, session);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  delayWrites(local, async () => {
    if (calls++ === 0) { started.resolve(); await release.promise; }
  });
  const write = (object: typeof first) => kind === "post"
    ? graffiti.post({ value: {}, channels: ["writes"] }, session)
    : graffiti.delete(object.url, session);
  const pending = write(first);
  await started.promise;
  try {
    now += 6000;
    await write(second);
    now += 6000;
    for await (const _ of graffiti.discover(["other"], {}, session)) {}
  } finally { release.resolve(); await pending; }
  // The first delete started with only a URL. The second operation's
  // channel was already idle by the time storage identified the first.
  expect(factory).toHaveBeenCalledTimes(kind === "post" ? 1 : 0);
});

test.each(["post", "delete"])("a known room stays open during a slow %s and expires after completion", async kind => {
  const { graffiti, local, raw, session } = await setup();
  const object = await graffiti.post({ value: {}, channels: ["game"] }, session);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  delayWrites(local, async () => { started.resolve(); await release.promise; });
  const pending = kind === "post"
    ? graffiti.post({ value: {}, channels: ["game"] }, session)
    : graffiti.delete(object.url, session);
  await started.promise;
  try {
    now += 6000;
    for await (const _ of graffiti.discover(["other"], {}, session)) {}
    expect(raw.leave).not.toHaveBeenCalled();
  } finally { release.resolve(); await pending; }
  now += 6000;
  for await (const _ of graffiti.discover(["other"], {}, session)) {}
  expect(raw.leave).toHaveBeenCalledOnce();
});

test.each([true, false])("an unrelated slow delete does not extend an idle room's lifetime (cached: %s)", async cached => {
  const { graffiti, local, raw, session } = await setup();
  if (cached) {
    factory.mockReturnValueOnce(transport());
    await graffiti.discover(["other"], {}, session).next();
  }
  const object = await (cached ? graffiti : local).post({ channels: ["other"], value: {} }, session);
  const release = Promise.withResolvers<void>();
  const remove = local.delete.bind(local);
  vi.spyOn(local, "delete").mockImplementationOnce(async (...args) => {
    await release.promise;
    return remove(...args);
  });
  const pending = graffiti.delete(object.url, session);
  try {
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
    await graffiti.discover(["idle-check"], {}).next();
    expect(raw.leave).toHaveBeenCalledOnce();
  } finally { release.resolve(); await pending; }
});

test.each(["post", "delete", "discover"])("a failed %s does not keep a room open", async kind => {
  const { graffiti, local, raw, session, cursor } = await setup();
  const failure = new Error("Storage unavailable");
  let pending: Promise<unknown>;
  if (kind === "post") {
    vi.spyOn(local, "post").mockRejectedValueOnce(failure);
    pending = graffiti.post({ value: {}, channels: ["game"] }, session);
  } else if (kind === "delete") {
    vi.spyOn(local, "delete").mockRejectedValueOnce(failure);
    pending = graffiti.delete("test:missing", session);
  } else {
    vi.spyOn(local, "discover").mockImplementationOnce(async function* () { throw failure; });
    pending = graffiti.discover(["game"], {}, { session, refresh: true }).next();
  }
  await expect(pending).rejects.toBe(failure);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  for await (const _ of graffiti.discover(["other"], {}, session)) {}
  expect(raw.leave).toHaveBeenCalledOnce();
});

test("synchronous discovery failure also releases its activity", async () => {
  const { graffiti, local, raw, session } = await setup();
  const failure = new Error("Could not create the storage iterator");
  vi.spyOn(local, "discover").mockImplementationOnce(() => { throw failure; });
  await expect(graffiti.discover(["game"], {}, session).next()).rejects.toBe(failure);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  for await (const _ of graffiti.discover(["other"], {}, session)) {}
  expect(raw.leave).toHaveBeenCalledOnce();
});

test("live cursors and objects expire, and idle rooms close", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  const proof = raw.identity.request.mock.calls.flatMap(([sub]) => sub.proofs)[0];
  expect((await local.get(proof, {}, session)).value.protocol).toBe("graffiti-wrapper-realtime/v4");
  const object = { url: "test:temporary", actor: peer.actor, channels: ["game"], value: { x: 1 } };
  await raw.receive({ object });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000);
  await expect(graffiti.continueDiscover(cursor, session).next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  await expect(graffiti.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  for await (const _ of graffiti.discover(["game"], {}, session)) { /* A new ordinary read. */ }
  expect(raw.leave).toHaveBeenCalledOnce();
  expect(factory).toHaveBeenCalledOnce();
  await vi.waitFor(async () => {
    await expect(local.get(proof, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  });
});

test("a burst cannot retain an unbounded live history", async () => {
  const { graffiti, raw, session, peer, cursor } = await setup();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  for (let frame = 0; frame < 2500; frame++) {
    const object = { url: `test:frame-${frame}`, actor: peer.actor, channels: ["game"], value: { frame } };
    await raw.receive({ object });
    await raw.receive({ object, tombstone: true });
  }
  await expect(graffiti.continueDiscover(cursor, session).next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  // Looking up a forgotten tombstone falls through to storage instead of
  // retaining its payload indefinitely merely to remember that it was deleted.
  const account = [...(graffiti as any).views.values()][0];
  expect(account.entries.size).toBeLessThanOrEqual(1024);
  expect(account.entries.has("test:frame-0")).toBe(false);
});

test("a slow peer does not queue every live update", async () => {
  const { graffiti, raw, session, peer } = await setup();
  await raw.receive({ object: { url: "test:ready", actor: peer.actor, channels: ["game"], value: {} } });
  const release = Promise.withResolvers<void>();
  raw.changes.send.mockImplementationOnce(() => release.promise);
  try {
    for (let frame = 0; frame < 50; frame++) await graffiti.post({ value: { frame }, channels: ["game"] }, session);
    expect(raw.changes.send).toHaveBeenCalledTimes(1);
  } finally { release.resolve(); }
  await vi.waitFor(async () => {
    await graffiti.post({ value: { latest: true }, channels: ["game"] }, session);
    expect(raw.changes.send.mock.calls.map(([change]) => change.object?.value)).toContainEqual({ latest: true });
  });
});

test("anonymous polling opens Nostr without writing an actor proof or passing a storage session", async () => {
  const { graffiti, local, raw } = await setup(false);
  const post = vi.spyOn(local, "post"), flush = vi.spyOn(local, "flush"), discover = vi.spyOn(local, "discover");
  for await (const _ of graffiti.discover(["public"], {})) {}
  for await (const _ of graffiti.discover(["public"], {})) {}
  expect(factory).toHaveBeenCalledOnce();
  expect(post).not.toHaveBeenCalled();
  expect(flush).not.toHaveBeenCalled();
  expect(discover.mock.calls.every(call => !call[2] || !("session" in call[2]) || !call[2].session)).toBe(true);
  expect(raw.identity.request).not.toHaveBeenCalled(); // Nobody to authenticate yet.
});

test("sessions share one room without sharing private caller views", async () => {
  const { graffiti, local, raw, session, peer } = await setup();
  const carol = { actor: "did:example:carol" };
  for await (const _ of graffiti.discover(["game"], {})) {}
  for await (const _ of graffiti.discover(["game"], {}, carol)) {}
  expect(factory).toHaveBeenCalledOnce();
  const change = { object: { url: "test:private-view", actor: peer.actor, channels: ["game"],
    allowed: [session.actor], value: { secret: true } } };
  await raw.receive(change, session.actor);
  expect(await graffiti.get(change.object.url, {}, session)).toMatchObject({ value: { secret: true } });
  await expect(graffiti.get(change.object.url, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(graffiti.get(change.object.url, {}, carol)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  const results = [];
  for await (const entry of graffiti.discover(["game"], {})) results.push(entry);
  expect(results).toEqual([]);
  local.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail: { actor: session.actor } }));
  await raw.receive(change, session.actor); // In-flight messages cannot recreate a logged-out view.
  await expect(graffiti.get(change.object.url, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  expect(raw.leave).not.toHaveBeenCalled();
  await raw.receive({ object: { ...change.object, url: "test:public-view", allowed: undefined } });
  expect(await graffiti.get("test:public-view", {})).toMatchObject({ value: { secret: true } });
});

test("a storage tombstone does not copy the owner's hidden channels into a public view", async () => {
  const { graffiti, local, cursor, session } = await setup();
  const object = await local.post({ value: {}, channels: ["game", "hidden"] }, session);
  // Populate the public view as a local or remote authenticated author would.
  await graffiti.post({ value: {}, channels: ["game"] }, session);
  const publicView = (graffiti as any).views.get(null);
  (graffiti as any).remember(publicView, { object: { ...object, channels: ["game"] } });
  await local.delete(object, session);
  const options = { session, maxSize: await graffiti.sizeOf(object) };
  const resume = vi.spyOn(local, "continueDiscover");
  for await (const _ of graffiti.continueDiscover(storageDue(cursor), options)) {}
  expect(resume).toHaveBeenCalledWith(expect.any(String), options);
  expect(publicView.entries.get(object.url).object.channels).toEqual(["game"]);
  expect(publicView.entries.get(object.url).tombstone).toBe(true);
});

test.each([undefined, null])("public allowed=%s is delivered anonymously", async allowed => {
  const { graffiti, raw, session } = await setup();
  const object = await graffiti.post({ value: { x: 1 }, channels: ["game"], allowed }, session);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.some(([message]) =>
    message.object?.url === object.url && message.recipient === null)).toBe(true));
});

test("applies read limits to masked live objects before storage sees them", async () => {
  const { graffiti, raw, session, peer, cursor } = await setup();
  const object = { url: "test:live-size", actor: peer.actor, channels: ["game", "hidden"], value: {} };
  await raw.receive({ object });
  const size = await graffiti.sizeOf({ ...object, channels: ["game"] });
  await expect(graffiti.get(object, {}, { session, maxSize: 0 })).rejects.toThrow(GraffitiErrorNotFound);
  const stream = graffiti.continueDiscover(cursor, { session, maxSize: size - 1 });
  expect((await stream.next()).done).toBe(true);
});

test.each(["post", "deletion"])("a higher limit expires a live cursor before storage can replay a skipped %s", async kind => {
  const { graffiti, local, cursor, session } = await setup();
  const object = await graffiti.post({ value: {}, channels: ["game"] }, session);
  if (kind === "deletion") await graffiti.delete(object, session);
  const skipped = await graffiti.continueDiscover(cursor, { session, maxSize: 0 }).next();
  if (!skipped.done) throw new Error("Expected an empty page");

  const read = vi.spyOn(local, "continueDiscover");
  // Omitting maxSize raises the limit from zero to the discovery default.
  const resumed = graffiti.continueDiscover(storageDue(skipped.value.cursor), session);
  await expect(resumed.next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  expect(read).not.toHaveBeenCalled();
});

test("a read can raise maxSize when opening a room, then uses the last page's effective limit", async () => {
  const { graffiti, cursor, session } = await setup(false);
  async function advance(cursor: string, maxSize?: number) {
    const end = await graffiti.continueDiscover(cursor, { session, maxSize }).next();
    if (!end.done) throw new Error("Expected an empty page");
    return end.value.cursor;
  }

  // The storage-only cursor can increase its limit while activating the room.
  const live = await advance(cursor, Infinity);
  const unlimited = await advance(live, Infinity);
  const smaller = await advance(unlimited, 32 * 1024);
  const same = await advance(smaller);
  await expect(advance(same, 32 * 1024 + 1)).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
  await expect(advance(same, Infinity)).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
});

test("only an authorized peer receives the notice and can request the body at its masked size", async () => {
  const { graffiti, raw, session, peer } = await setup();
  await raw.subscribe(0);
  const value = { bytes: new Blob([new Uint8Array(4096)]) };
  const object = await graffiti.post({
    value, channels: ["game", "hidden"], allowed: [peer.actor, "did:example:other"],
  }, session);
  const masked = { ...object, channels: ["game"], allowed: [peer.actor] };
  const size = await graffiti.sizeOf(masked);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.map(([packet]) => packet)).toEqual([
    { url: object.url, actor: session.actor, recipient: peer.actor, size },
  ]));

  const read = raw.body.onRequest.mock.calls[0][0];
  const getView = { ...masked, channels: [] };
  const request = { url: object.url, actor: session.actor, recipient: peer.actor };
  expect(await read({ ...request, recipient: null }, { peerId: "peer" })).toBeNull();
  expect(decode(await read(request, { peerId: "peer" }))).toEqual({
    ...getView, value: { bytes: new Uint8Array(4096) },
  });

  await raw.subscribe(size);
  const next = await graffiti.post({ value, channels: object.channels, allowed: object.allowed }, session);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.at(-1)?.[0].object?.url).toBe(next.url));
  await raw.subscribe(0);
  await graffiti.delete(object.url, session);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.at(-1)?.[0]).toEqual({
    url: object.url, actor: session.actor, recipient: peer.actor, size, tombstone: true,
  }));
});

test("only a recent post uses a compact deletion when the peer accepts full bodies", async () => {
  const { graffiti, local, raw, session } = await setup();
  const input = { channels: ["game"], value: { bytes: new Blob(["payload"]) } };
  const recent = await graffiti.post(input, session);
  await vi.waitFor(() => expect(raw.changes.send).toHaveBeenCalledOnce());
  const size = await graffiti.sizeOf(recent);
  await graffiti.delete(recent.url, session);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.at(-1)?.[0]).toEqual({
    url: recent.url, actor: session.actor, recipient: null, size, tombstone: true,
  }));
  const older = await local.post(input, session);
  await graffiti.delete(older.url, session);
  await vi.waitFor(() => expect(raw.changes.send.mock.calls.at(-1)?.[0]).toMatchObject({
    object: { url: older.url }, recipient: null, tombstone: true,
  }));
});

test("a deletion notice reuses the cached body even after the sender leaves", async () => {
  const { graffiti, raw, session, peer, cursor } = await setup();
  const object = { actor: peer.actor, url: "test:cached", channels: ["game"], value: { n: 1 } };
  await raw.receive({ object });
  await raw.receive({ url: object.url, actor: object.actor, size: await graffiti.sizeOf(object), tombstone: true });
  raw.disconnect();
  const page = graffiti.continueDiscover(cursor, session);
  expect((await page.next()).value).toEqual({ object, tombstone: true });
  expect((await page.next()).done).toBe(true);
  expect(raw.body.request).not.toHaveBeenCalled();
});

test.each([true, false])("a missing deletion body never holds up complete updates (connected: %s)", async connected => {
  const { graffiti, raw, session, peer, cursor } = await setup();
  const object = { actor: peer.actor, url: "test:missed", channels: ["game"], value: { n: 1 } };
  const newer = { ...object, url: "test:newer", value: { n: 2 } };
  const release = Promise.withResolvers<Uint8Array>();
  const started = Promise.withResolvers<void>();
  raw.body.request.mockImplementationOnce(() => { started.resolve(); return release.promise; });
  await raw.receive({ actor: peer.actor, url: object.url, size: await graffiti.sizeOf(object), tombstone: true });
  const page = graffiti.continueDiscover(cursor, session);
  try {
    const first = page.next();
    await started.promise;
    expect(raw.body.request).toHaveBeenCalledWith(
      { actor: peer.actor, url: object.url, recipient: null, tombstone: true }, expect.anything(),
    );
    await raw.receive({ object: newer });
    expect((await first).value).toEqual({ object: newer });
    if (!connected) raw.disconnect();
    release.resolve(await graffitiToCBOR({ ...object, channels: [] }));
    if (connected) expect((await page.next()).value).toEqual({ object, tombstone: true });
    expect((await page.next()).done).toBe(true);
    await expect(graffiti.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  } finally { release.resolve(new Uint8Array()); await page.return({ cursor: "" }); }
});

test("a late body cannot revive a post after its deletion overtakes the request", async () => {
  const { graffiti, raw, session, peer, cursor } = await setup();
  const object = { actor: peer.actor, url: "test:late", channels: ["game"], value: {} };
  const release = Promise.withResolvers<Uint8Array>();
  const started = Promise.withResolvers<void>();
  raw.body.request.mockImplementationOnce(() => { started.resolve(); return release.promise; });
  await raw.receive({ actor: peer.actor, url: object.url, size: await graffiti.sizeOf(object) });
  const page = graffiti.continueDiscover(cursor, session);
  try {
    const first = page.next();
    await started.promise;
    await raw.receive({ object, tombstone: true });
    expect((await first).value).toEqual({ object, tombstone: true });
    release.resolve(await graffitiToCBOR({ ...object, channels: [] }));
    expect((await page.next()).done).toBe(true);
  } finally { release.resolve(new Uint8Array()); await page.return({ cursor: "" }); }
});

test("a bounded subscription skips a peer-only object and larger reads share one direct request", async () => {
  const { graffiti, local, raw, session, peer, cursor } = await setup();
  const options = { session, maxSize: 0 };
  const end = await graffiti.continueDiscover(cursor, options).next();
  if (!end.done) throw new Error("Expected an empty page");
  expect(raw.identity.request.mock.calls.at(-1)?.[0]).toEqual({ proofs: expect.any(Array), maxSize: 0 });

  const object = { actor: peer.actor, url: "test:only-on-peer", channels: ["game"], value: { color: "blue" } };
  const size = await graffiti.sizeOf(object);
  await raw.receive({ actor: peer.actor, url: object.url, size });
  const stream = graffiti.continueDiscover(end.value.cursor, options);
  expect((await stream.next()).done).toBe(true);
  const masked = { ...object, channels: [] };
  const getSize = await graffiti.sizeOf(masked);
  const storage = vi.spyOn(local, "get");
  await expect(graffiti.get(object, {}, { session, maxSize: getSize - 1 })).rejects.toThrow(GraffitiErrorNotFound);
  expect(raw.body.request).not.toHaveBeenCalled();
  raw.body.request.mockResolvedValue(await graffitiToCBOR(masked));
  const reads = await Promise.all([
    graffiti.get(object, {}, { session, maxSize: getSize }),
    graffiti.get(object, {}, session),
  ]);
  expect(reads).toEqual([masked, masked]);
  expect(await graffiti.get(object, {}, session)).toEqual(masked);
  expect(raw.body.request).toHaveBeenCalledTimes(1);
  expect(storage).not.toHaveBeenCalled();
  const nonmatching = graffiti.discover(["game"], { properties: { value: { required: ["absent"] } } }, session);
  expect((await nonmatching.next()).done).toBe(true);
});

test("overlapping discovery calls advertise the largest active limit", async () => {
  const { graffiti, raw, session } = await setup();
  const object = await graffiti.post({ value: {}, channels: ["game"] }, session);
  const maxSize = await graffiti.sizeOf(object);
  const large = graffiti.discover(["game"], {}, { session, maxSize: Infinity });
  const small = graffiti.discover(["game"], {}, { session, maxSize });
  try {
    expect((await large.next()).done).toBe(false);
    expect((await small.next()).done).toBe(false);
    expect(raw.identity.request.mock.calls.at(-1)?.[0].maxSize).toBeNull();
    await large.return({ cursor: "" });
    await vi.waitFor(() => expect(raw.identity.request.mock.calls.at(-1)?.[0].maxSize).toBe(maxSize));
  } finally {
    await large.return({ cursor: "" });
    await small.return({ cursor: "" });
  }
});

test("slow readers can finish a page and receive outstanding deletions on the next", async () => {
  const { graffiti, cursor, raw, session, peer } = await setup();
  const frame = { actor: peer.actor, url: "test:frame", channels: ["game"], value: {} };
  const first = { ...frame, url: "test:first" }, second = { ...frame, url: "test:second" };
  const release = Promise.withResolvers<Uint8Array>();
  raw.body.request.mockReturnValueOnce(release.promise)
    .mockResolvedValueOnce(await graffitiToCBOR({ ...second, channels: [] }));
  await raw.receive({ object: frame });
  for (const object of [first, second]) {
    await raw.receive({ actor: peer.actor, url: object.url, size: await graffiti.sizeOf(object), tombstone: true });
  }
  const page = graffiti.continueDiscover(cursor, session);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    expect((await page.next()).value).toEqual({ object: frame });
    await vi.advanceTimersByTimeAsync(75); // The reader is still processing the frame.
    const end = await page.next();
    if (!end.done) throw new Error("Expected a cursor while the peer is busy");
    expect(raw.body.request).toHaveBeenCalledOnce();
    vi.useRealTimers();

    release.resolve(await graffitiToCBOR({ ...first, channels: [] }));
    const resumed = graffiti.continueDiscover(end.value.cursor, session);
    for (const object of [first, second]) expect((await resumed.next()).value).toEqual({ object, tombstone: true });
    expect((await resumed.next()).done).toBe(true);
    expect(raw.body.request).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); release.resolve(new Uint8Array()); await page.return({ cursor: "" }); }
});

test("activating a second channel cannot replay a post skipped by a storage-only cursor", async () => {
  const { graffiti, session } = await setup();
  await graffiti.post({ channels: ["game", "other"], value: {} }, session);
  // The author's object is still live in game. The other channel is idle.
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1500);
  const empty = await graffiti.discover(["other"], {}, { session, maxSize: 0 }).next();
  if (!empty.done) throw new Error("The post was not skipped");
  expect(factory).toHaveBeenCalledOnce();
  factory.mockReturnValueOnce(transport());
  const next = graffiti.continueDiscover(empty.value.cursor, session);
  expect((await next.next()).done).toBe(true);
  expect(factory).toHaveBeenCalledTimes(2);
});

test("a delayed live post cannot undo a storage deletion when there was no cached copy", async () => {
  const { graffiti, local, peer, session, raw, cursor } = await setup();
  const object = await local.post({ channels: ["game"], value: {} }, peer);
  await local.delete(object, peer);
  const stored = graffiti.continueDiscover(storageDue(cursor), session);
  expect((await stored.next()).value).toMatchObject({ tombstone: true, object: { url: object.url } });
  const end = await stored.next();
  if (!end.done) throw new Error("Expected the next cursor");
  await raw.receive({ object });
  expect((await graffiti.continueDiscover(end.value.cursor, session).next()).done).toBe(true);
  await expect(graffiti.get(object, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  await expect(graffiti.get(object, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
});

test("public cache eviction cannot hide a retained private post from fresh discovery", async () => {
  const { graffiti, peer, session, raw } = await setup();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const object = { actor: peer.actor, url: "test:private", channels: ["game"], allowed: [session.actor], value: {} };
  await raw.receive({ object });
  for (let i = 0; i < 1025; i++) {
    await raw.receive({ object: { actor: peer.actor, url: "test:public-" + i, channels: ["game"], value: {} } });
  }
  expect((await graffiti.get(object, {}, session)).url).toEqual(object.url);
  const hits = [];
  const schema = { properties: { url: { const: object.url } } };
  for await (const entry of graffiti.discover(["game"], schema, session)) hits.push(entry);
  expect(hits).toEqual([{ object }]);
});

test("a slow public peer cannot hold up a private deletion or start duplicate reads", async () => {
  const { graffiti, raw, session, peer, cursor } = await setup();
  const post = { actor: peer.actor, channels: ["game"], value: {} };
  const shared = { ...post, url: "test:public" };
  const secret = { ...post, url: "test:private", allowed: [session.actor] };
  const release = Promise.withResolvers<Uint8Array>();
  raw.body.request.mockImplementation(({ recipient }) =>
    recipient ? graffitiToCBOR({ ...secret, channels: [] }) : release.promise);
  await raw.receive({ actor: peer.actor, url: shared.url, size: await graffiti.sizeOf(shared), tombstone: true });
  await raw.receive({ actor: peer.actor, url: secret.url, size: await graffiti.sizeOf(secret), tombstone: true }, session.actor);
  try {
    const pages = [graffiti.continueDiscover(cursor, session), graffiti.continueDiscover(cursor, session)];
    for (const result of await Promise.all(pages.map(page => page.next()))) {
      expect(result.value).toEqual({ object: secret, tombstone: true });
    }
    for (const page of pages) expect((await page.next()).done).toBe(true);
    expect(raw.body.request).toHaveBeenCalledTimes(2);
  } finally { release.resolve(new Uint8Array()); }
});

test("a higher limit expires a storage cursor if another caller already activated the channel", async () => {
  const { graffiti, local, peer, session, raw } = await setup(false);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1500);
  const object = await local.post({ channels: ["game"], value: {} }, peer);
  const skipped = await graffiti.discover(["game"], {}, { session, maxSize: 0 }).next();
  if (!skipped.done) throw new Error("Expected an empty page");
  expect(factory).not.toHaveBeenCalled();

  for await (const entry of graffiti.discover(["game"], {}, session)) expect(entry).toMatchObject({ object });
  await raw.connect();
  await raw.receive({ object });
  const next = graffiti.continueDiscover(skipped.value.cursor, session);
  await expect(next.next()).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
});

test("a stalled public body request does not block a different room's peer", async () => {
  const { graffiti, local, session, cursor, raw, binding, peer } = await setup();
  const second = transport();
  factory.mockReturnValueOnce(second);
  const chat = await graffiti.discover(["chat"], {}, session).next();
  if (!chat.done) throw new Error("Expected an empty room");
  const active = await graffiti.continueDiscover(chat.value.cursor, session).next();
  if (!active.done) throw new Error("Expected an empty page");
  const carol = { actor: "did:example:carol" };
  const proof = await local.post({ channels: [], value: { ...binding.value, channel: "chat" } }, carol);
  second.bindings = [proof.url];
  await second.connect();

  const slow = { actor: peer.actor, url: "test:game", channels: ["game"], value: {} };
  const fast = { actor: carol.actor, url: "test:chat", channels: ["chat"], value: {} };
  const release = Promise.withResolvers<null>();
  raw.body.request.mockReturnValue(release.promise);
  second.body.request.mockResolvedValue(await graffitiToCBOR({ ...fast, channels: [] }));
  await raw.receive({ actor: slow.actor, url: slow.url, tombstone: true, size: await graffiti.sizeOf(slow) });
  await second.receive({ actor: fast.actor, url: fast.url, tombstone: true, size: await graffiti.sizeOf(fast) });
  try {
    expect((await graffiti.continueDiscover(cursor, session).next()).done).toBe(true);
    expect(raw.body.request).toHaveBeenCalledOnce();
    const page = graffiti.continueDiscover(active.value.cursor, session);
    expect((await page.next()).value).toEqual({ object: fast, tombstone: true });
    expect((await page.next()).done).toBe(true);
  } finally { release.resolve(null); }
});
