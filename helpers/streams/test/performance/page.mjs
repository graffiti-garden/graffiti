import { GraffitiDecentralized } from "/decentralized/index.js";
import { GraffitiRealtime } from "/realtime/index.js";
import { postStream, discoverStreams } from "/streaming/index.js";

// Test instrumentation only. Timestamp every stage without modifying the wire
// format or requesting hardware permissions.
const samples = { capture: [], encoded: [], decoded: [], posted: [], received: [], renders: [], playout: [], outbox: [], connections: [], errors: [] };
const now = () => performance.timeOrigin + performance.now();
for (const [type, track, stage] of [
  ["AudioEncoder", "audio", "encoded"], ["VideoEncoder", "video", "encoded"],
  ["AudioDecoder", "audio", "decoded"], ["VideoDecoder", "video", "decoded"],
]) {
  const Native = globalThis[type];
  if (!Native) continue;
  globalThis[type] = class extends Native {
    constructor(options) {
      super({ ...options, output(frame, metadata) {
        samples[stage].push({ at: now(), track, timestamp: frame.timestamp,
          duration: frame.duration, frames: frame.numberOfFrames });
        options.output(frame, metadata);
      } });
    }
  };
}
const pcs = [];
const NativeRTC = RTCPeerConnection;
globalThis.RTCPeerConnection = class extends NativeRTC {
  constructor(config) {
    super(config); pcs.push(this);
    this.id = pcs.length;
    this.candidates = { local: {}, remote: {} };
    for (const event of ["connectionstatechange", "iceconnectionstatechange", "icegatheringstatechange"]) {
      this.addEventListener(event, () => samples.connections.push({ at: now(), event, ...this.status() }));
    }
    this.addEventListener("icecandidate", event => this.count("local", event.candidate));
    this.addEventListener("icecandidateerror", event => samples.connections.push({ at: now(), id: this.id, event: "ICE error", code: event.errorCode }));
  }
  count(side, candidate) {
    if (!candidate?.candidate) return;
    const type = / typ (\w+)/.exec(candidate.candidate)?.[1] || "unknown";
    this.candidates[side][type] = (this.candidates[side][type] || 0) + 1;
  }
  async setRemoteDescription(description) {
    await super.setRemoteDescription(description);
    for (const candidate of description.sdp?.split("\r\n") || []) {
      if (candidate.startsWith("a=candidate:")) this.count("remote", { candidate });
    }
    samples.connections.push({ at: now(), event: "remote description", type: description.type, ...this.status() });
  }
  async addIceCandidate(candidate) { await super.addIceCandidate(candidate); this.count("remote", candidate); }
  status() {
    return { id: this.id, state: this.connectionState, ice: this.iceConnectionState,
      gathering: this.iceGatheringState, signaling: this.signalingState, candidates: structuredClone(this.candidates) };
  }
};
const oldKeys = Cache.prototype.keys;
let scans = 0;
Cache.prototype.keys = function (...args) { scans++; return oldKeys.apply(this, args); };
function traceCache() {
  const cacheResponses = new WeakSet();
  const match = Cache.prototype.match;
  Cache.prototype.match = async function (...args) {
    const start = now();
    const response = await match.apply(this, args);
    samples.outbox.push({ at: now(), method: "cache.match", ms: now() - start });
    if (response) cacheResponses.add(response);
    return response;
  };
  const arrayBuffer = Response.prototype.arrayBuffer;
  Response.prototype.arrayBuffer = async function (...args) {
    const start = now();
    const result = await arrayBuffer.apply(this, args);
    if (cacheResponses.has(this)) samples.outbox.push({ at: now(), method: "cache.body", ms: now() - start });
    return result;
  };
}

let storage, graffiti, session, publishing, discovery, input, interval, audio, monitorContext, video;
const channel = "performance";
const seen = new Set();

function observe(iterator) {
  // Preserve return() so cancelling a read still releases the underlying room.
  const next = iterator.next.bind(iterator);
  iterator.next = async (...args) => {
    const result = await next(...args);
    if (!result.done) {
      const entry = result.value;
      const frame = entry.object?.value.moq;
      if (frame && !entry.tombstone && !seen.has(entry.object.url)) {
        seen.add(entry.object.url);
        samples.received.push({ at: now(), track: frame.track, timestamp: frame.timestamp,
          group: frame.group, frame: frame.frame });
      }
      if (entry.error) samples.errors.push(String(entry.error));
    }
    return result;
  };
  return iterator;
}

globalThis.lab = {
  async setup({ users, sharedInbox, relayUrl, userIndex = 0, peerOnly = false, details = false }) {
    if (details) traceCache();
    const user = users[userIndex];
    session = { actor: user.actor };
    storage = new GraffitiDecentralized({ defaultInboxEndpoints: [sharedInbox], gracePeriod: 1000 });
    const raw = storage.graffiti;
    const service = endpoint => ({ serviceEndpoint: endpoint, authorizationEndpoint: "https://localhost:5173/auth", token: user.token });
    raw.sessions.resolveSession = requested => {
      if (requested.actor !== user.actor) throw new Error("The test account is not signed in");
      return {
        actor: user.actor, tokens: [], servicesByAuthorization: [],
        storageBucket: service(user.bucketEndpoint), personalInbox: service(user.inboxEndpoint),
        sharedInboxes: [service(sharedInbox)],
      };
    };
    raw.dids.resolve = async actor => {
      const account = users.find(user => user.actor === actor);
      return { id: actor, service: account ? [
        { id: "#graffitiStorageBucket", type: "GraffitiStorageBucket", serviceEndpoint: account.bucketEndpoint },
        { id: "#graffitiPersonalInbox", type: "GraffitiInbox", serviceEndpoint: account.inboxEndpoint },
        { id: "#graffitiSharedInbox_0", type: "GraffitiInbox", serviceEndpoint: sharedInbox },
      ] : [] };
    };
    for (const method of ["post", "delete"]) {
      const original = storage[method].bind(storage);
      storage[method] = async (...args) => {
        const start = now();
        try { return await original(...args); }
        finally { samples.outbox.push({ at: now(), method, ms: now() - start }); }
      };
    }
    if (peerOnly) {
      // Shared storage would otherwise deliver the sender's frames before RTC.
      // Keep all real storage/discovery work, but require the media to cross RTC.
      for (const method of ["discover", "continueDiscover"]) {
        const original = storage[method].bind(storage);
        storage[method] = (...args) => (async function* () {
          const iterator = original(...args);
          try {
            while (true) {
              const result = await iterator.next();
              if (result.done) return result.value;
              if (!result.value.object?.value.moq) yield result.value;
            }
          } finally { await iterator.return({ cursor: "" }); }
        })();
      }
    }
    graffiti = new GraffitiRealtime(storage, { relayUrls: [relayUrl], iceServers: [] });
    const post = graffiti.post.bind(graffiti);
    graffiti.post = async (...args) => {
      const start = now();
      const object = await post(...args);
      const frame = object.value.moq;
      if (frame) samples.posted.push({ at: now(), ms: now() - start, track: frame.track,
        timestamp: frame.timestamp, group: frame.group, frame: frame.frame });
      return object;
    };
    for (const method of ["discover", "continueDiscover"]) {
      const original = graffiti[method].bind(graffiti);
      graffiti[method] = (...args) => observe(original(...args));
    }
    return { timeOrigin: performance.timeOrigin };
  },
  async history(count) {
    for (let frame = 0; frame < count; frame++) {
      const object = await storage.post({ value: { frame, payload: "x".repeat(4000) }, channels: [channel] }, session);
      await storage.delete(object, session);
    }
    // Verify a fresh discovery after the simulated workload.
    for await (const entry of storage.discover([channel], {}, session)) {
      if (entry.error) throw entry.error;
    }
  },
  async retained() {
    // Opening a guessed cache would silently report zero after a client upgrade.
    const name = (await caches.keys()).find(key => /^graffiti-decentralized-outbox-v\d+:writes$/.test(key));
    if (!name) throw new Error("Missing Decentralized outbox");
    return { outbox: (await (await caches.open(name)).keys()).length };
  },
  async publish(fakeCamera = false) {
    audio = new AudioContext();
    await audio.resume();
    const oscillator = audio.createOscillator();
    const destination = audio.createMediaStreamDestination();
    oscillator.connect(destination); oscillator.start();
    input = destination.stream;
    if (fakeCamera) {
      const camera = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360, frameRate: 15 } });
      input.addTrack(camera.getVideoTracks()[0]);
      const preview = document.createElement("video");
      preview.muted = true; preview.playsInline = true; preview.srcObject = camera;
      document.body.append(preview);
      await preview.play();
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = 640; canvas.height = 360;
      document.body.append(canvas);
      const ctx = canvas.getContext("2d");
      let frame = 0;
      interval = setInterval(() => {
        ctx.fillStyle = `hsl(${frame++ * 15} 70% 50%)`;
        ctx.fillRect(0, 0, 640, 360);
        ctx.fillStyle = "white"; ctx.font = "30px sans-serif";
        ctx.fillText(String(frame), frame * 7 % 500, 180);
        samples.capture.push({ at: now(), frame });
      }, 1000 / 15);
      input.addTrack(canvas.captureStream(15).getVideoTracks()[0]);
    }
    publishing = postStream(graffiti, input, { channels: [channel], value: {} }, session);
    void publishing.done.catch(error => samples.errors.push(String(error)));
    return publishing.id;
  },
  async play(id) {
    // Public discovery, including source setup, is part of the measured startup.
    discovery = discoverStreams(graffiti, [channel], {});
    const { value, done } = await discovery.next();
    if (done) throw new Error("Discovery ended during setup");
    if (value.error) throw value.error;
    if (value.tombstone || value.id !== id) throw new Error("Unexpected stream");
    // Only one publication is expected. Playback continues between calls to next().
    discovery.next().then(({ value, done }) => {
      if (!done) samples.errors.push(String(value.error ?? "Unexpected stream change"));
    }).catch(error => samples.errors.push(String(error)));
    video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.srcObject = value.stream;
    document.body.append(video);
    await video.play();
    interval = setInterval(() => samples.renders.push({ at: now(), videoFrames: video.getVideoPlaybackQuality().totalVideoFrames }), 50);
  },
  async unmute() {
    // Probe the returned native stream, not MoQ's private audio graph.
    monitorContext = new AudioContext();
    await monitorContext.resume();
    await monitorContext.audioWorklet.addModule("/monitor.mjs");
    const source = monitorContext.createMediaStreamSource(video.srcObject);
    const monitor = new AudioWorkletNode(monitorContext, "continuity-monitor");
    monitor.port.onmessage = event => samples.playout.push({ at: now(), ...event.data });
    source.connect(monitor); monitor.connect(monitorContext.destination);
    video.muted = false;
    await video.play();
  },
  status() { return { videoFrames: video?.getVideoPlaybackQuality().totalVideoFrames ?? 0,
    connections: pcs.map(pc => pc.status()), errors: samples.errors }; },
  resetSamples() { for (const [name, values] of Object.entries(samples)) if (name !== "errors") values.length = 0; },
  snapshot() { return { samples, scans, timeOrigin: performance.timeOrigin, at: now(), visibility: document.visibilityState }; },
  async stop() {
    clearInterval(interval);
    await discovery?.return();
    await publishing?.stop();
    input?.getTracks().forEach(track => track.stop());
    await audio?.close();
    await monitorContext?.close();
    video?.remove();
    await graffiti.close();
  },
};
