import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import type { Protocol } from "../../../implementations/decentralized/client/dist/4-protocol/index.js";
import type { FrameObject } from "../src/schema.js";
import { postStream, discoverStreams } from "@graffiti-garden/helper-streams";
import { GraffitiErrorCursorExpired, type Graffiti, type GraffitiReadOptions } from "@graffiti-garden/api";

const alice = { actor: "did:example:alice" };
const bob = { actor: "did:example:bob" };
const local = () => new GraffitiLocal({ pouchDBOptions: { name: crypto.randomUUID() }, continueBuffer: 0 });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Give Vitest concrete schemas so TypeScript 5 can infer the mock signatures.
type Methods = {
  post: typeof Graffiti.prototype.post<{}>;
  discover: typeof Graffiti.prototype.discover<{}>;
  continueDiscover: typeof Graffiti.prototype.continueDiscover<{}>;
};
const spy = <K extends keyof Methods>(graffiti: Graffiti, method: K) => vi.spyOn(graffiti as Methods, method);

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// Register cleanup as each resource is created, including when a later setup step fails.
function stopAfterTest<T extends { stop(): Promise<void> }>(handle: T) {
  onTestFinished(() => handle.stop());
  return handle;
}

function publish(graffiti: Graffiti, stream: MediaStream, channel: string) {
  return stopAfterTest(postStream(graffiti, stream, { channels: [channel], value: {} }, alice));
}

async function input(video = false) {
  const context = new AudioContext();
  await context.resume();
  const oscillator = context.createOscillator();
  const destination = context.createMediaStreamDestination();
  oscillator.connect(destination); oscillator.start();
  const stream = destination.stream;
  onTestFinished(async () => {
    stream.getTracks().forEach(track => track.stop());
    await context.close();
  });
  if (!video) return stream;

  const canvas = document.createElement("canvas");
  canvas.width = 160; canvas.height = 90;
  const graphics = canvas.getContext("2d")!;
  let frame = 0;
  const timer = setInterval(() => {
    graphics.fillStyle = `hsl(${frame++ * 15} 70% 50%)`;
    graphics.fillRect(0, 0, canvas.width, canvas.height);
  }, 50);
  onTestFinished(() => clearInterval(timer));
  stream.addTrack(canvas.captureStream(20).getVideoTracks()[0]);
  return stream;
}

async function play(stream: MediaStream) {
  const video = document.createElement("video");
  video.muted = true; video.playsInline = true;
  document.body.append(video);
  onTestFinished(() => video.remove());
  video.srcObject = stream;
  await video.play();
  return video;
}

async function expectAudio(stream: MediaStream) {
  const context = new AudioContext();
  onTestFinished(() => context.close());
  await context.resume();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  await vi.waitFor(() => {
    analyser.getFloatTimeDomainData(samples);
    expect(Math.max(...samples.map(Math.abs))).toBeGreaterThan(0.01);
  }, { timeout: 10_000 });
}

function closeAfterTest<T>(results: AsyncGenerator<T, void>) {
  onTestFinished(async () => { await results.return(); });
  return results;
}

async function next<T>(results: AsyncGenerator<T, void>) {
  const item = await results.next();
  if (item.done) throw new Error("Discovery ended unexpectedly");
  return item.value;
}

async function firstStream(graffiti: Graffiti, channel: string, options?: GraffitiReadOptions | typeof alice | null) {
  const discovery = closeAfterTest(discoverStreams(graffiti, [channel], {}, options));
  const result = await next(discovery);
  if (result.error) throw result.error;
  if (result.tombstone) throw new Error("Expected a live stream");
  return { ...result, discovery };
}

async function remaining(graffiti: Graffiti, channel: string) {
  const objects = [];
  for await (const entry of graffiti.discover([channel], {}, alice)) {
    if (entry.error) throw entry.error;
    if (!entry.tombstone) objects.push(entry.object);
  }
  return objects;
}

test("native A/V output plays, records, supports late joining and expires after the publisher stops", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input(true);
  const removals: number[] = [], posted = new Map<string, number>();
  const post = graffiti.post.bind(graffiti), remove = graffiti.delete.bind(graffiti);
  spy(graffiti, "post").mockImplementation(async (...args) => {
    const object = await post<{}>(...args); posted.set(object.url, performance.now()); return object;
  });
  vi.spyOn(graffiti, "delete").mockImplementation(async (...args) => {
    const object = await remove(...args);
    const time = posted.get(object.url);
    if (time !== undefined) { removals.push(performance.now() - time); posted.delete(object.url); }
    return object;
  });
  const flush = vi.spyOn(graffiti, "flush");
  const publication = stopAfterTest(postStream(graffiti, capture, { channels: [channel], value: { label: "Camera" } }, alice));
  await sleep(1500); // Original frames have already been deleted.
  const { id, object, stream, discovery } = await firstStream(graffiti, channel);
  expect(id).toBe(publication.id);
  expect(object.actor).toBe(alice.actor);
  expect(stream).toBeInstanceOf(MediaStream);
  expect(stream.getTracks().map(track => track.kind).sort()).toEqual(["audio", "video"]);
  const video = await play(stream);
  await expectAudio(stream);
  await vi.waitFor(() => {
    expect(video.videoWidth).toBe(160);
    expect(video.getVideoPlaybackQuality().totalVideoFrames).toBeGreaterThan(15);
  }, { timeout: 10_000 });
  const recorder = new MediaRecorder(stream);
  const recorded = new Promise<Blob>(resolve => { recorder.ondataavailable = event => resolve(event.data); });
  recorder.start(); await sleep(500); recorder.stop();
  expect((await recorded).size).toBeGreaterThan(1000);
  expect(flush).not.toHaveBeenCalled();
  expect(removals.length).toBeGreaterThan(50);
  expect(Math.max(...removals)).toBeLessThan(1000);
  const tracks = stream.getTracks();
  await publication.stop();
  expect(await next(discovery)).toEqual({ id, object, tombstone: true });
  expect(tracks.every(track => track.readyState === "ended")).toBe(true);
  expect(await remaining(graffiti, channel)).toEqual([]);
  expect(capture.getTracks().every(track => track.readyState === "live")).toBe(true);
});

test("one query starts only matching players, once per publication, with inferred metadata", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input(true);
  const post = (label: string, actor = alice) => stopAfterTest(
    postStream(graffiti, capture, { channels: [channel], value: { label } }, actor),
  );
  const a = post("Screen"), b = post("Screen");
  post("Camera");
  post("Screen", bob);
  const reads = spy(graffiti, "discover");
  const started = new Map<string, MediaStream>();
  const outputs = vi.spyOn(HTMLCanvasElement.prototype, "captureStream");
  const schema = { properties: { actor: { const: alice.actor }, value: {
    properties: { label: { const: "Screen" } }, required: ["label"],
  } } } as const;
  const discovery = closeAfterTest(discoverStreams(graffiti, [channel], schema));
  for (let i = 0; i < 2; i++) {
    const result = await next(discovery);
    if (result.error) throw result.error;
    if (result.tombstone) throw new Error("Stream ended early");
    const label: "Screen" = result.object.value.label;
    expect(label).toBe("Screen");
    started.set(result.id, result.stream);
  }
  expect([...started.keys()].sort()).toEqual([a.id, b.id].sort());
  const pending = discovery.next();
  await sleep(750);
  expect(reads).toHaveBeenCalledOnce();
  expect(outputs).toHaveBeenCalledTimes(2);
  const closing = discovery.return();
  await discovery.return();
  await closing;
  expect((await pending).done).toBe(true);
  expect([...started.values()].every(stream => !stream.active)).toBe(true);
  expect(capture.active).toBe(true);
});

test("private streams require an allowed session, including at late join", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input();
  const privatePost = stopAfterTest(postStream(graffiti, capture, {
    channels: [channel], allowed: [bob.actor], value: { label: "private" },
  }, alice));
  const publicStreams = closeAfterTest(discoverStreams(graffiti, [channel], {}, null));
  const first = next(publicStreams);
  const privateStream = await firstStream(graffiti, channel, bob);
  expect(privateStream.id).toBe(privatePost.id);
  await expectAudio(privateStream.stream);
  const publicPost = publish(graffiti, capture, channel);
  expect(await first).toMatchObject({ id: publicPost.id, stream: expect.any(MediaStream) });
  const pending = publicStreams.next();
  await sleep(500);
  await publicStreams.return();
  expect((await pending).done).toBe(true);
});

test("an unsupported video source reports one error while another source plays audio", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  const camera = publish(graffiti, await input(true), channel);
  const mic = publish(graffiti, await input(), channel);
  vi.stubGlobal("VideoDecoder", undefined);
  const discovery = closeAfterTest(discoverStreams(graffiti, [channel], {}));
  const events = [await next(discovery), await next(discovery)];
  expect(events).toContainEqual({ id: camera.id, error: expect.any(Error) });
  expect(events).toContainEqual(expect.objectContaining({ id: mic.id, stream: expect.any(MediaStream) }));
  const pending = discovery.next();
  await sleep(750);
  await discovery.return();
  expect((await pending).done).toBe(true);
});

test("partial native audio fails explicitly and video-only playback still works", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input(true);
  vi.stubGlobal("AudioDecoder", undefined);
  const mic = postStream(graffiti, capture, { channels: [channel], value: {} }, alice);
  await expect(mic.done).rejects.toThrow("native audio WebCodecs");
  publish(graffiti, new MediaStream(capture.getVideoTracks()), channel);
  const { stream } = await firstStream(graffiti, channel);
  expect(stream.getAudioTracks()).toHaveLength(0);
  expect((await play(stream)).videoWidth).toBe(160);
});

test("return before the first next never opens a query", async () => {
  const graffiti = local(), reads = spy(graffiti, "discover");
  const discovery = discoverStreams(graffiti, ["empty"], {});
  await discovery.return();
  expect((await discovery.next()).done).toBe(true);
  expect(reads).not.toHaveBeenCalled();
});

test("return interrupts a blocked read and ignores its late result", async () => {
  const graffiti = local(), closed = vi.fn();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  spy(graffiti, "discover").mockImplementation(async function* () {
    try {
      started.resolve();
      await release.promise;
      yield { error: new Error("late result"), origin: "test" };
      return { cursor: "unused" };
    } finally { closed(); }
  });
  const discovery = discoverStreams(graffiti, ["empty"], {});
  const pending = discovery.next();
  try {
    await started.promise;
    await discovery.return();
    expect((await pending).done).toBe(true);
  } finally { release.resolve(); }
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect((await discovery.next()).done).toBe(true);
}, 2500);

test.each([undefined, 0, 2048, 5 * 1024 * 1024])("every read respects maxSize = %s and session", async maxSize => {
  const graffiti = local(), channel = crypto.randomUUID();
  const reads = spy(graffiti, "discover"), pages = spy(graffiti, "continueDiscover");
  const options = Object.freeze({ session: alice, maxSize, refresh: false });
  const expected = { ...options, maxSize: maxSize ?? 3 * 1024 * 1024 };
  const discovery = discoverStreams(graffiti, [channel], {}, options);
  const pending = discovery.next();
  try {
    await vi.waitFor(() => expect(pages).toHaveBeenCalled());
    expect(reads.mock.calls[0][2]).toEqual(expected);
    expect(pages.mock.calls[0][1]).toEqual(expected);
  } finally { await discovery.return(); }
  expect((await pending).done).toBe(true);
});

test("a blocked page cannot prevent expiry and a cursor reset cannot revive a stale header", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  const publication = publish(graffiti, await input(), channel);
  const { discovery, stream, object, id } = await firstStream(graffiti, channel);
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const restart = spy(graffiti, "discover");
  spy(graffiti, "continueDiscover").mockImplementationOnce(async function* () {
    await release.promise;
    throw new GraffitiErrorCursorExpired();
  });
  await publication.stop();
  // The consumer is paused at yield and Graffiti is blocked in next().
  await vi.waitFor(() => expect(stream.active).toBe(false), { timeout: 4500 });
  expect(await next(discovery)).toEqual({ id, object, tombstone: true });
  await graffiti.post({ channels: [channel], value: object.value }, alice);
  const pending = discovery.next();
  release.resolve();
  await vi.waitFor(() => expect(restart).toHaveBeenCalled());
  await sleep(400);
  await discovery.return();
  expect((await pending).done).toBe(true);
});

test("a slow consumer skips a stream that started and ended between reads", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), mic = await input();
  publish(graffiti, mic, channel);
  const { discovery, stream } = await firstStream(graffiti, channel);

  const camera = await input(true);
  const outputs = vi.spyOn(HTMLCanvasElement.prototype, "captureStream");
  const brief = publish(graffiti, new MediaStream(camera.getVideoTracks()), channel);
  await vi.waitFor(() => expect(outputs).toHaveReturnedTimes(1), { timeout: 4000 });
  const unseen = outputs.mock.results[0].value as MediaStream;
  expect(unseen.active).toBe(true);
  await brief.stop();
  await vi.waitFor(() => expect(unseen.active).toBe(false), { timeout: 4500 });

  await expectAudio(stream);
  const later = publish(graffiti, mic, channel);
  expect(await next(discovery)).toMatchObject({ id: later.id, stream: expect.any(MediaStream) });
});

test("return stops one discovery while another keeps playing the same publication", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  publish(graffiti, await input(), channel);
  const a = await firstStream(graffiti, channel), b = await firstStream(graffiti, channel);
  await a.discovery.return();
  expect(a.stream.active).toBe(false);
  await expectAudio(b.stream);
});

test("breaking a for-await loop closes every player and leaves inputs live", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input();
  publish(graffiti, capture, channel);
  publish(graffiti, capture, channel);
  const outputs: MediaStream[] = [];
  for await (const result of discoverStreams(graffiti, [channel], {})) {
    if (result.error) throw result.error;
    if (result.tombstone) throw new Error("Stream ended early");
    outputs.push(result.stream);
    if (outputs.length === 2) break;
  }
  expect(outputs).toHaveLength(2);
  expect(outputs.every(stream => !stream.active)).toBe(true);
  expect(capture.active).toBe(true);
});

test("a fatal read error stops playback even while the consumer is paused", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  publish(graffiti, await input(), channel);
  const { discovery, stream } = await firstStream(graffiti, channel);
  const failure = new Error("Reading failed");
  spy(graffiti, "continueDiscover").mockImplementationOnce(async function* () { throw failure; });
  await vi.waitFor(() => expect(stream.active).toBe(false));
  await expect(discovery.next()).rejects.toBe(failure);
  expect((await discovery.next()).done).toBe(true);
});

test("late viewers see the last draw on a stationary canvas", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d")!;
  const input = canvas.captureStream(); // Capture both draws even if capture starts quickly.
  onTestFinished(() => input.getTracks().forEach(track => track.stop()));
  publish(graffiti, input, channel);
  context.fillStyle = "red";
  context.fillRect(0, 0, canvas.width, canvas.height);
  await (await firstStream(graffiti, channel)).discovery.return();
  context.fillStyle = "lime";
  context.fillRect(0, 0, canvas.width, canvas.height);
  await sleep(800); // The last real frame has been deleted. Do not draw again.
  const video = await play((await firstStream(graffiti, channel)).stream);
  const sample = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  await vi.waitFor(() => {
    sample.drawImage(video, 0, 0, 1, 1);
    expect(sample.getImageData(0, 0, 1, 1).data[1]).toBeGreaterThan(180);
  }, { timeout: 2500 });
}, 6000);

test("Decentralized with a one-second grace period cancels frames before upload", async () => {
  const graffiti = new GraffitiDecentralized({ gracePeriod: 1000 });
  // Use the actual protocol and outbox. Only the signed-in account and bucket are test doubles.
  const protocol = graffiti["graffiti"] as Protocol;
  const service = { serviceEndpoint: "https://example.test/", token: "test" };
  vi.spyOn(protocol.sessions, "resolveSession").mockReturnValue({
    ...alice, storageBucket: service, personalInbox: service, sharedInboxes: [service],
  });
  const put = vi.spyOn(protocol.buckets, "put").mockRejectedValue(new Error("Unexpected upload"));
  const capture = await input(true);
  const publication = publish(graffiti, capture, crypto.randomUUID());
  await sleep(2500);
  const name = (await caches.keys()).find(key => /^graffiti-decentralized-outbox-v\d+:writes$/.test(key));
  expect(name).toBeDefined();
  const cache = await caches.open(name!);
  const pending = await cache.keys();
  expect(pending.length).toBeGreaterThan(0);
  expect(pending.length).toBeLessThan(100);
  expect(put).not.toHaveBeenCalled();
  await publication.stop();
  await sleep(1100);
  expect(put).not.toHaveBeenCalled();
  expect(await cache.keys()).toHaveLength(0);
});

test("one stalled deletion does not hold up cleanup of later frames", async () => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const gate = Promise.withResolvers<void>();
  const remove = graffiti.delete.bind(graffiti);
  let calls = 0, deleted = 0;
  vi.spyOn(graffiti, "delete").mockImplementation(async (...args) => {
    if (++calls === 1) await gate.promise;
    const result = await remove(...args); deleted++; return result;
  });
  const publication = postStream(graffiti, capture, { channels: [channel], value: {} }, alice);
  try {
    await vi.waitFor(() => expect(deleted).toBeGreaterThan(20), { timeout: 2000 });
  } finally {
    gate.resolve(); await publication.stop();
  }
  expect(await remaining(graffiti, channel)).toEqual([]);
});

test("stop works immediately during setup and leaves the caller's tracks live", async () => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const post = spy(graffiti, "post");
  const publication = postStream(graffiti, capture, { channels: [channel], value: {} }, alice);
  const stopping = publication.stop();
  await Promise.all([stopping, publication.stop(), publication.done]);
  expect(post).not.toHaveBeenCalled();
  expect(capture.getTracks().every(track => track.readyState === "live")).toBe(true);
});

test("done reports setup and publishing failures, including a storage AbortError", async () => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const invalid = postStream(graffiti, new MediaStream(), { channels: [channel], value: {} }, alice);
  await expect(invalid.done).rejects.toThrow("no live audio or video tracks");
  const failure = new DOMException("Storage unavailable", "AbortError");
  spy(graffiti, "post").mockRejectedValue(failure);
  const publication = postStream(graffiti, capture, { channels: [channel], value: {} }, alice);
  await expect(publication.done).rejects.toBe(failure);
  expect(capture.getTracks().every(track => track.readyState === "live")).toBe(true);
  expect(await remaining(graffiti, channel)).toEqual([]);
});

test("unsupported video encoding rejects done before posting", async () => {
  const graffiti = local(), capture = await input(true);
  const video = new MediaStream(capture.getVideoTracks());
  const post = spy(graffiti, "post");
  vi.spyOn(VideoEncoder, "isConfigSupported").mockResolvedValue({ supported: false });
  const publication = postStream(graffiti, video, { channels: ["unsupported"], value: {} }, alice);
  await expect(publication.done).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  expect(video.active).toBe(true);
}, 8000);

test("an already-ended input fails setup and ending a video-only input closes the publication", async () => {
  const graffiti = local(), capture = await input(true), channel = crypto.randomUUID();
  const video = capture.getVideoTracks()[0];
  const stream = new MediaStream([video]);
  const posting = spy(graffiti, "post");
  const publication = publish(graffiti, stream, channel);
  await firstStream(graffiti, channel);
  const attempts = posting.mock.calls.length;
  video.stop(); // Programmatic stop does not fire the track's ended event.
  await publication.done;
  expect(posting).toHaveBeenCalledTimes(attempts);
  expect(await remaining(graffiti, channel)).toEqual([]);
  const ended = postStream(graffiti, stream, { channels: [channel], value: {} }, alice);
  await expect(ended.done).rejects.toThrow("no live audio or video tracks");
}, 7500);

test("muting video keeps sharing, but ending it stops publication and leaves the mic live locally", async () => {
  const graffiti = local(), capture = await input(true), channel = crypto.randomUUID();
  const publication = publish(graffiti, capture, channel);
  await firstStream(graffiti, channel);
  const video = capture.getVideoTracks()[0];
  video.enabled = false;
  expect(await Promise.race([publication.done.then(() => "ended"), sleep(650)])).toBeUndefined();
  video.stop();
  await publication.done;
  expect(capture.active).toBe(true);
  expect(capture.getAudioTracks()[0].readyState).toBe("live");
  expect(await remaining(graffiti, channel)).toEqual([]);
}, 4000);

test.each([true, false])("stop waits for an in-flight post and reports its outcome (failure = %s)", async fails => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const write = graffiti.post.bind(graffiti);
  const failure = new Error("Write failed during stop");
  spy(graffiti, "post").mockImplementationOnce(async (...args) => {
    started.resolve();
    await release.promise;
    if (fails) throw failure;
    return write<{}>(...args);
  });
  const publication = postStream(graffiti, capture, { channels: [channel], value: {} }, alice);
  try {
    await started.promise;
    const stopping = publication.stop();
    release.resolve();
    if (fails) {
      await expect(stopping).rejects.toBe(failure);
      await expect(publication.done).rejects.toBe(failure);
    } else await Promise.all([stopping, publication.done]);
    expect(await remaining(graffiti, channel)).toEqual([]);
  } finally {
    release.resolve();
    await publication.stop().catch(() => {});
  }
});

test("a discovery error preserves its origin and does not end a query", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), error = new Error("Inbox unavailable");
  spy(graffiti, "continueDiscover").mockImplementationOnce(async function* (cursor) {
    yield { error, origin: "test:inbox" };
    return { cursor };
  });
  const discovery = closeAfterTest(discoverStreams(graffiti, [channel], {}));
  expect(await next(discovery)).toEqual({ error, origin: "test:inbox" });
  const post = publish(graffiti, await input(), channel);
  expect(await next(discovery)).toMatchObject({ id: post.id, stream: expect.any(MediaStream) });
});

test("a late delete error rejects both stop and done", async () => {
  const graffiti = local(), failure = new Error("Delete failed");
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const remove = graffiti.delete.bind(graffiti);
  vi.spyOn(graffiti, "delete").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    await remove(...args);
    throw failure;
  });
  const post = postStream(graffiti, await input(), { channels: [crypto.randomUUID()], value: {} }, alice);
  await entered.promise;
  const stopped = post.stop();
  release.resolve();
  await expect(stopped).rejects.toBe(failure);
  await expect(post.done).rejects.toBe(failure);
});

test("cleanup owns the original output tracks even if the application changes the stream", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  publish(graffiti, await input(true), channel);
  const { discovery, stream } = await firstStream(graffiti, channel);
  const original = stream.getTracks();
  const added = (await input()).getAudioTracks()[0];
  for (const track of original) stream.removeTrack(track);
  stream.addTrack(added);
  await discovery.return();
  expect(added.readyState).toBe("live");
  expect(original.every(track => track.readyState === "ended")).toBe(true);
});

test("local references resolve against the application's schema", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  const schema = {
    definitions: { author: { const: alice.actor } },
    properties: { actor: { $ref: "#/definitions/author" } },
  } as const;
  const pub = publish(graffiti, await input(), channel);
  const discovery = closeAfterTest(discoverStreams(graffiti, [channel], schema));
  expect(await next(discovery)).toMatchObject({ id: pub.id, stream: expect.any(MediaStream) });
});

function stallVideoRead(graffiti: Graffiti) {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const read = graffiti.continueDiscover.bind(graffiti);
  let block = true;
  spy(graffiti, "continueDiscover").mockImplementation((...args) => {
    const iterator = read<{}>(...args);
    const next = iterator.next.bind(iterator);
    iterator.next = async () => {
      const item = await next();
      if (block && !item.done && !item.value.error && !item.value.tombstone) {
        const frame = (item.value.object as FrameObject).value.moq;
        if (frame?.track === "video" && frame.frame > 0) {
          block = false;
          const bytes = frame.payload.arrayBuffer.bind(frame.payload);
          frame.payload.arrayBuffer = async () => { entered.resolve(); await release.promise; return bytes(); };
        }
      }
      return item;
    };
    return iterator;
  });
  onTestFinished(() => release.resolve());
  return entered.promise;
}

test("return can interrupt a video frame read without writing to closed MoQ tracks", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  publish(graffiti, await input(true), channel);
  const { discovery, stream } = await firstStream(graffiti, channel);
  await stallVideoRead(graffiti);
  await discovery.return();
  expect(stream.active).toBe(false);
  expect((await discovery.next()).done).toBe(true);
}, 5500);

test("a stalled video payload cannot expire an unrelated audio publication", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  publish(graffiti, await input(), channel);
  const { discovery, stream } = await firstStream(graffiti, channel);
  const camera = publish(graffiti, await input(true), channel);
  expect(await next(discovery)).toMatchObject({ id: camera.id });
  await stallVideoRead(graffiti);
  await sleep(3500);
  expect(stream.active).toBe(true);
  await expectAudio(stream);
});

test("an invalid schema rejects the first next before playback", async () => {
  const discovery = discoverStreams(local(), ["room"], { type: "invalid" } as never);
  await expect(discovery.next()).rejects.toMatchObject({ name: "GraffitiErrorInvalidSchema" });
});

test("a browser that rejects the video codec never gets a blank live stream", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), inputStream = await input(true);
  const publication = publish(graffiti, new MediaStream(inputStream.getVideoTracks()), channel);
  vi.spyOn(VideoDecoder, "isConfigSupported").mockResolvedValue({ supported: false });
  const discovery = closeAfterTest(discoverStreams(graffiti, [channel], {}));
  expect(await next(discovery)).toEqual({ id: publication.id, error: expect.any(Error) });
});
