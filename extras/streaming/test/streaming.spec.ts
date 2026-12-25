import { expect, test, vi } from "vitest";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { GraffitiDecentralized } from "@graffiti-garden/implementation-decentralized";
import type { Protocol } from "../../../implementations/decentralized/client/dist/4-protocol/index.js";
import { postStream, discoverStreams, type ReceivedStream, type PostedStream } from "@graffiti-garden/streaming";
import type { Graffiti } from "@graffiti-garden/api";

const alice = { actor: "did:example:alice" };
const bob = { actor: "did:example:bob" };
const local = () => new GraffitiLocal({ pouchDBOptions: { name: crypto.randomUUID() }, continueBuffer: 0 });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function input(video = false) {
  const context = new AudioContext();
  await context.resume();
  const oscillator = context.createOscillator();
  const destination = context.createMediaStreamDestination();
  oscillator.connect(destination); oscillator.start();
  const stream = destination.stream;
  const canvas = document.createElement("canvas");
  canvas.width = 160; canvas.height = 90;
  const graphics = canvas.getContext("2d")!;
  let frame = 0;
  const timer = setInterval(() => {
    graphics.fillStyle = `hsl(${frame++ * 15} 70% 50%)`;
    graphics.fillRect(0, 0, canvas.width, canvas.height);
  }, 50);
  if (video) stream.addTrack(canvas.captureStream(20).getVideoTracks()[0]);
  return { stream, async close() {
    clearInterval(timer); stream.getTracks().forEach(track => track.stop()); await context.close();
  } };
}
async function source(graffiti: Graffiti, channel: string, session = alice) {
  const discovery = discoverStreams(graffiti, [channel], {}, { session });
  const next = await discovery.next();
  if (next.done || next.value.error || next.value.tombstone) throw new Error("Expected a live stream");
  return { discovery, result: next.value };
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
  const posting = vi.spyOn(graffiti, "post").mockImplementation(async (...args) => {
    const object = await post(...args); posted.set(object.url, performance.now()); return object;
  });
  const deleting = vi.spyOn(graffiti, "delete").mockImplementation(async (...args) => {
    const object = await remove(...args);
    const time = posted.get(object.url);
    if (time !== undefined) { removals.push(performance.now() - time); posted.delete(object.url); }
    return object;
  });
  const flush = vi.spyOn(graffiti, "flush");
  let publication: PostedStream | undefined, receiver: ReceivedStream | undefined;
  let discovery: ReturnType<typeof discoverStreams> | undefined;
  const video = document.createElement("video"); video.muted = true; video.playsInline = true; document.body.append(video);
  const monitor = new AudioContext(); await monitor.resume();
  try {
    publication = postStream(graffiti, capture.stream, { channels: [channel], value: { label: "Camera" } }, alice);
    await sleep(1500); // Original announcements and media frames have already been deleted.
    const found = await source(graffiti, channel); discovery = found.discovery;
    expect(found.result.id).toBe(publication.id);
    expect(found.result.object.actor).toBe(alice.actor);
    receiver = found.result.receive();
    expect(receiver.stream).toBeInstanceOf(Promise);
    const stream = await receiver.stream;
    expect(stream).toBeInstanceOf(MediaStream);
    expect(stream.getTracks().map(track => track.kind).sort()).toEqual(["audio", "video"]);
    video.srcObject = stream; await video.play();
    const audio = monitor.createMediaStreamSource(stream), analyser = monitor.createAnalyser();
    audio.connect(analyser); const samples = new Float32Array(analyser.fftSize);
    await vi.waitFor(() => {
      expect(video.videoWidth).toBe(160);
      expect(video.getVideoPlaybackQuality().totalVideoFrames).toBeGreaterThan(15);
      analyser.getFloatTimeDomainData(samples);
      expect(Math.max(...samples.map(Math.abs))).toBeGreaterThan(0.01);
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
    await receiver.done;
    expect(tracks.every(track => track.readyState === "ended")).toBe(true);
    const ended = await discovery.next();
    expect(ended.done).toBe(false);
    expect(ended.value).toMatchObject({ id: publication.id, tombstone: true });
    const expired = found.result.receive();
    await expect(expired.stream).rejects.toThrow("no longer live");
    await expect(expired.done).rejects.toThrow("no longer live");
    expect(await remaining(graffiti, channel)).toEqual([]);
    expect(capture.stream.getTracks().every(track => track.readyState === "live")).toBe(true);
  } finally {
    await receiver?.stop(); await discovery?.return(); await publication?.stop();
    await capture.close(); await monitor.close(); video.remove();
    posting.mockRestore(); deleting.mockRestore(); flush.mockRestore();
  }
});

test("schema-filtered continuous discovery distinguishes streams by one actor and hides renewals", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input();
  const events: unknown[] = [], filtered: unknown[] = [], publicEvents: unknown[] = [];
  const schema = { properties: { actor: { const: alice.actor }, value: {
    properties: { label: { const: "Screen" } }, required: ["label"],
  } } } as const;
  const all = discoverStreams(graffiti, [channel], {}, bob);
  const selected = discoverStreams(graffiti, [channel], schema, { session: bob });
  const anonymous = discoverStreams(graffiti, [channel], {});
  const collectAll = (async () => { for await (const event of all) events.push(event); })();
  const collectSelected = (async () => { for await (const event of selected) {
    if (!event.error) { const label: "Screen" = event.object.value.label; expect(label).toBe("Screen"); }
    filtered.push(event);
  } })();
  const collectPublic = (async () => { for await (const event of anonymous) publicEvents.push(event); })();
  const camera = postStream(graffiti, capture.stream, { channels: [channel], value: { label: "Camera" }, allowed: [bob.actor] }, alice);
  const screen = postStream(graffiti, capture.stream, { channels: [channel], value: { label: "Screen" }, allowed: [bob.actor] }, alice);
  try {
    await vi.waitFor(() => { expect(events).toHaveLength(2); expect(filtered).toHaveLength(1); }, { timeout: 3000 });
    expect(camera.id).not.toBe(screen.id);
    await sleep(1500);
    expect(events).toHaveLength(2); expect(publicEvents).toEqual([]);
    await camera.stop();
    await vi.waitFor(() => expect(events).toHaveLength(3), { timeout: 5000 });
    expect(events[2]).toMatchObject({ id: camera.id, tombstone: true });
    expect(filtered).toHaveLength(1);
  } finally {
    await Promise.all([all.return(), selected.return(), anonymous.return()]);
    await Promise.all([collectAll, collectSelected, collectPublic]);
    await camera.stop(); await screen.stop(); await capture.close();
  }
});

test.each([-4000, 4000])("clock skew of %i ms allows playback and local expiry even with a paused consumer", async offset => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input(true);
  const publish = graffiti.post.bind(graffiti);
  const post = vi.spyOn(graffiti, "post").mockImplementation((draft, session) => {
    // Shift the producer's entire clock, including both media and announcements.
    const value = draft.value as { moq?: { expires: number }; liveStream?: { expires: number } };
    const packet = value.moq ?? value.liveStream;
    if (packet) packet.expires += offset;
    return publish(draft, session);
  });
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  const { discovery, result } = await source(graffiti, channel);
  const video = document.createElement("video"); video.muted = true; document.body.append(video);
  let receiver: ReceivedStream | undefined;
  try {
    // No next() calls for longer than the lease. The source should still be usable.
    await sleep(3400);
    receiver = result.receive();
    video.srcObject = await receiver.stream;
    await video.play();
    await vi.waitFor(() => expect(video.getVideoPlaybackQuality().totalVideoFrames).toBeGreaterThan(5), { timeout: 2500 });
    const next = discovery.next();
    expect(await Promise.race([next, sleep(300)])).toBeUndefined();
    await publication.stop();
    const stopped = performance.now();
    const [ended] = await Promise.all([next, receiver.done]);
    expect(ended.value).toMatchObject({ id: result.id, tombstone: true });
    expect(performance.now() - stopped).toBeLessThan(4000);
    expect(video.srcObject.active).toBe(false);
  } finally {
    await discovery.return(); await receiver?.stop(); await publication.stop();
    post.mockRestore(); video.remove(); await capture.close();
  }
}, 14000);

test("a burst of saved announcements, duplicates and older renewals cannot keep a source alive", async () => {
  const graffiti = local(), channel = crypto.randomUUID();
  const expires = Date.now() + 60_000;
  const announce = (n: number) => graffiti.post({ channels: [channel], value: { liveStream: {
    format: "moq-hang/2", id: "saved", audio: false, video: true,
    catalog: { group: 0, payload: new Blob(["catalog"]) }, expires: expires + n * 500,
  } } }, alice);
  await announce(0); await announce(1);
  const discovery = discoverStreams(graffiti, [channel], {});
  try {
    const first = discovery.next();
    expect(await Promise.race([first, sleep(600)])).toBeUndefined();
    await announce(2);
    const arrival = await first;
    expect(arrival.value).toMatchObject({ id: JSON.stringify([alice.actor, "saved"]) });
    const next = discovery.next();
    // An out-of-order arrival and duplicate both look fresh on a wall clock.
    await sleep(1500);
    await announce(1); await announce(2);
    expect(await Promise.race([next, sleep(2200)])).toMatchObject({ value: { tombstone: true } });
  } finally { await discovery.return(); }
}, 6000);

test("return interrupts pending discovery even when storage is stalled", async () => {
  const graffiti = local();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const closed = vi.fn();
  const read = vi.spyOn(graffiti, "discover").mockImplementation(async function* () {
    try {
      started.resolve();
      await release.promise;
      // Only a queued return() will close this generator at the late yield.
      yield { error: new Error("late result"), origin: "test" };
      return { cursor: "unused" };
    } finally { closed(); }
  });
  const discovery = discoverStreams(graffiti, [crypto.randomUUID()], {});
  try {
    const pending = discovery.next();
    await started.promise;
    await expect(discovery.return()).resolves.toMatchObject({ done: true });
    await expect(pending).resolves.toMatchObject({ done: true });
    await expect(discovery.next()).resolves.toMatchObject({ done: true });
    await expect(discovery.return()).resolves.toMatchObject({ done: true });
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    read.mockRestore();
  }
  await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
}, 3000);

test("a receiver can stop during setup without affecting the next receiver", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input();
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  const { discovery, result } = await source(graffiti, channel);
  const first = result.receive();
  let second: ReceivedStream | undefined;
  try {
    await Promise.all([first.stop(), first.stop(), first.done]);
    await expect(first.stream).rejects.toMatchObject({ name: "AbortError" });
    second = result.receive();
    await discovery.return();
    const stream = await second.stream;
    expect(stream.getAudioTracks()[0].readyState).toBe("live");
    await second.stop();
    expect(stream.active).toBe(false);
  } finally {
    await second?.stop(); await discovery.return(); await publication.stop(); await capture.close();
  }
});

test("video-only receivers can stop independently of discovery and each other", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input(true);
  const audio = capture.stream.getAudioTracks()[0];
  audio.stop(); capture.stream.removeTrack(audio);
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  const { discovery, result } = await source(graffiti, channel);
  const one = result.receive(), two = result.receive();
  const video = document.createElement("video"); video.muted = true; document.body.append(video);
  try {
    const [first, second] = await Promise.all([one.stream, two.stream]);
    expect(second.getAudioTracks()).toHaveLength(0);
    video.srcObject = second;
    await video.play();
    await one.stop(); await one.done;
    expect(first.getVideoTracks()[0].readyState).toBe("ended");
    await discovery.return(); // Receiver lifetime does not depend on continued source discovery.
    const before = video.getVideoPlaybackQuality().totalVideoFrames;
    await vi.waitFor(() => expect(video.getVideoPlaybackQuality().totalVideoFrames).toBeGreaterThan(before + 5));
  } finally {
    await one.stop(); await two.stop(); await discovery.return(); await publication.stop(); await capture.close(); video.remove();
  }
});

test("Decentralized with a one-second grace period cancels frames and announcements before upload", async () => {
  const graffiti = new GraffitiDecentralized({ gracePeriod: 1000 });
  // Use the actual protocol and outbox. Only the signed-in account and bucket are test doubles.
  const protocol = graffiti["graffiti"] as Protocol;
  const service = { serviceEndpoint: "https://example.test/", token: "test" };
  vi.spyOn(protocol.sessions, "resolveSession").mockReturnValue({
    ...alice, storageBucket: service, personalInbox: service, sharedInboxes: [service],
  });
  const put = vi.spyOn(protocol.buckets, "put").mockRejectedValue(new Error("Unexpected upload"));
  const capture = await input(true);
  const publication = postStream(graffiti, capture.stream, { channels: [crypto.randomUUID()], value: {} }, alice);
  try {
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
  } finally { await publication.stop(); await capture.close(); }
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
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  try {
    await vi.waitFor(() => expect(deleted).toBeGreaterThan(20), { timeout: 2000 });
  } finally {
    gate.resolve(); await publication.stop(); await capture.close();
  }
  expect(await remaining(graffiti, channel)).toEqual([]);
});

test("leases expire even while underlying discovery is stalled", async () => {
  const graffiti = local(), channel = crypto.randomUUID(), capture = await input();
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  const { discovery, result } = await source(graffiti, channel);
  const receiver = result.receive();
  await receiver.stream;
  const gate = Promise.withResolvers<void>();
  const stalled = vi.spyOn(graffiti, "continueDiscover").mockImplementation(async function* () {
    await gate.promise; return { cursor: "unused" };
  });
  try {
    const tombstone = await discovery.next();
    expect(tombstone.value).toMatchObject({ id: result.id, tombstone: true });
    await receiver.done;
  } finally {
    gate.resolve(); stalled.mockRestore(); await discovery.return(); await receiver.stop(); await publication.stop(); await capture.close();
  }
});

test("stop works immediately during setup and leaves the caller's tracks live", async () => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const post = vi.spyOn(graffiti, "post");
  try {
    const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
    const stopping = publication.stop();
    await Promise.all([stopping, publication.stop(), publication.done]);
    expect(post).not.toHaveBeenCalled();
    expect(capture.stream.getTracks().every(track => track.readyState === "live")).toBe(true);
  } finally { post.mockRestore(); await capture.close(); }
});

test("done reports setup and publishing failures, including a storage AbortError", async () => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const invalid = postStream(graffiti, new MediaStream(), { channels: [channel], value: {} }, alice);
  await expect(invalid.done).rejects.toThrow("no live audio or video tracks");
  const failure = new DOMException("Storage unavailable", "AbortError");
  const post = vi.spyOn(graffiti, "post").mockRejectedValue(failure);
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  try {
    await expect(publication.done).rejects.toBe(failure);
    expect(capture.stream.getTracks().every(track => track.readyState === "live")).toBe(true);
    expect(await remaining(graffiti, channel)).toEqual([]);
  } finally { post.mockRestore(); await publication.stop().catch(() => {}); await capture.close(); }
});

test("an already-ended input fails setup and ending a video-only input closes the publication", async () => {
  const graffiti = local(), capture = await input(true), channel = crypto.randomUUID();
  const video = capture.stream.getVideoTracks()[0];
  const stream = new MediaStream([video]);
  const posting = vi.spyOn(graffiti, "post");
  const publication = postStream(graffiti, stream, { channels: [channel], value: {} }, alice);
  const { discovery, result } = await source(graffiti, channel);
  try {
    const attempts = posting.mock.calls.length;
    video.stop(); // Programmatic stop does not fire the track's ended event.
    await publication.done;
    expect(posting).toHaveBeenCalledTimes(attempts);
    expect(await remaining(graffiti, channel)).toEqual([]);
    const ended = postStream(graffiti, stream, { channels: [channel], value: {} }, alice);
    await expect(ended.done).rejects.toThrow("no live audio or video tracks");
    expect((await discovery.next()).value).toMatchObject({ id: result.id, tombstone: true });
  } finally { await discovery.return(); await publication.stop(); await capture.close(); }
}, 7500);

test("losing one selected track ends the fixed A/V publication without stopping the other input", async () => {
  const graffiti = local(), capture = await input(true), channel = crypto.randomUUID();
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
  const { discovery } = await source(graffiti, channel);
  try {
    capture.stream.getVideoTracks()[0].stop();
    await publication.done;
    expect(capture.stream.getAudioTracks()[0].readyState).toBe("live");
    expect(await remaining(graffiti, channel)).toEqual([]);
  } finally { await discovery.return(); await publication.stop(); await capture.close(); }
}, 4000);

test.each([true, false])("stop waits for an in-flight post and reports its outcome (failure = %s)", async fails => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const write = graffiti.post.bind(graffiti);
  const failure = new Error("Write failed during stop");
  const post = vi.spyOn(graffiti, "post").mockImplementationOnce(async (...args) => {
    started.resolve();
    await release.promise;
    if (fails) throw failure;
    return write(...args);
  });
  const publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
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
    release.resolve(); post.mockRestore();
    await publication.stop().catch(() => {});
    await capture.close();
  }
});

test("audio-only output works with the Opus polyfill and recovers from a failed worker load", async () => {
  const graffiti = local(), capture = await input(), channel = crypto.randomUUID();
  for (const name of ["AudioEncoder", "AudioDecoder", "AudioData", "EncodedAudioChunk"]) vi.stubGlobal(name, undefined);
  let publication: PostedStream | undefined, receiver: ReceivedStream | undefined;
  let discovery: ReturnType<typeof discoverStreams> | undefined;
  const context = new AudioContext(); await context.resume();
  try {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
    const failed = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
    await expect(failed.done).rejects.toThrow("Loading the Opus worker failed");
    fetch.mockRestore();
    publication = postStream(graffiti, capture.stream, { channels: [channel], value: {} }, alice);
    const found = await source(graffiti, channel); discovery = found.discovery;
    receiver = found.result.receive();
    const stream = await receiver.stream;
    expect(stream.getVideoTracks()).toHaveLength(0);
    const node = context.createMediaStreamSource(stream), analyser = context.createAnalyser();
    node.connect(analyser); const samples = new Float32Array(analyser.fftSize);
    await vi.waitFor(() => { analyser.getFloatTimeDomainData(samples); expect(Math.max(...samples.map(Math.abs))).toBeGreaterThan(.01); }, { timeout: 10_000 });
  } finally {
    await receiver?.stop(); await discovery?.return(); await publication?.stop();
    await capture.close(); await context.close(); vi.unstubAllGlobals();
  }
});
