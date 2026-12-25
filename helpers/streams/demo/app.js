import { GraffitiDecentralized } from "/decentralized/index.js";
import { GraffitiRealtime } from "/realtime/index.js";
import { postStream, discoverStreams } from "/streaming/index.js";

const $ = id => document.getElementById(id);
const version = 17;
const run = crypto.randomUUID();
const entries = [];
const publications = new Map();
const receivers = new Map();
const traffic = { frames: 0, bytes: 0, deleted: 0, maxLifetimeMs: 0 };
const uploads = { audio: 0, video: 0, announcements: 0, other: 0 };
const pending = new Map();
const peers = new Set();
let session;

function log(event, detail) {
  entries.push({ time: new Date().toISOString(), event, detail });
  if (entries.length > 100) entries.shift();
  $("log").textContent = entries.map(entry => `${entry.time.slice(11, 23)} ${entry.event} ${JSON.stringify(entry.detail ?? "")}`).join("\n");
}
function report(stage, error) {
  $("error").textContent = `${stage}: ${error?.message || error}`;
  log(stage, { name: error?.name, message: error?.message || String(error) });
}
window.addEventListener("unhandledrejection", event => report("Unhandled error", event.reason));
window.addEventListener("error", event => report("Script error", event.error || event.message));

// Track browser connections for the device diagnostics.
const NativeRTC = window.RTCPeerConnection;
window.RTCPeerConnection = class extends NativeRTC {
  constructor(config) {
    super(config);
    peers.add(this);
    this.addEventListener("connectionstatechange", () => {
      log("WebRTC", { state: this.connectionState, ice: this.iceConnectionState });
      if (this.connectionState === "closed") peers.delete(this);
    });
  }
};
const storage = new GraffitiDecentralized({ gracePeriod: 1000 });
const graffiti = new GraffitiRealtime(storage);

// Demo-only instrumentation at the integrated client's upload boundary.
// Count attempts without logging record contents, storage keys or credentials.
const { buckets, storageRecordEncoder } = storage.graffiti;
const put = buckets.put.bind(buckets);
buckets.put = (...args) => {
  let kind = "other";
  try {
    const { value } = storageRecordEncoder.decode(args[2]);
    const track = value.moq?.track;
    if (track === "audio" || track === "video") kind = track;
    else if (value.liveStream) kind = "announcements";
  } catch { /* Other bucket writes may use a different record format. */ }
  uploads[kind]++;
  log("Storage upload attempted", { kind });
  return put(...args);
};
const post = graffiti.post.bind(graffiti), remove = graffiti.delete.bind(graffiti);
graffiti.post = async (...args) => {
  const object = await post(...args);
  if (object.value.moq || object.value.liveStream) pending.set(object.url, performance.now());
  if (object.value.moq) {
    traffic.frames++;
    traffic.bytes += object.value.moq.payload.size;
  }
  return object;
};
graffiti.delete = async (...args) => {
  const object = await remove(...args);
  const started = pending.get(object.url);
  if (started !== undefined) {
    traffic.deleted++;
    traffic.maxLifetimeMs = Math.max(traffic.maxLifetimeMs, Math.round(performance.now() - started));
    pending.delete(object.url);
  }
  return object;
};

const channel = new URLSearchParams(location.hash.slice(1)).get("channel") || `stream-test:${crypto.randomUUID()}`;
history.replaceState(null, "", `#${new URLSearchParams({ channel })}`);
$("channel").value = channel;
$("login").disabled = false;
$("identity").textContent = "Viewing public streams. Sign in to share.";
$("login").onclick = async () => {
  const writer = session;
  if (!writer) return graffiti.login().catch(error => report("Account", error));
  $("login").disabled = $("start").disabled = true;
  try {
    // Deleting queued frames still requires a valid session. Each done handler reports errors.
    await Promise.allSettled(Array.from(publications.values(), publication => publication.stop()));
    await graffiti.logout(writer);
  } catch (error) {
    report("Sign-out", error);
  } finally {
    $("login").disabled = false;
    $("start").disabled = !session;
  }
};
graffiti.sessionEvents.addEventListener("login", event => {
  if (event.detail.error) { report("Sign-in", event.detail.error); return; }
  session = event.detail.session;
  $("identity").textContent = session.actor;
  $("login").textContent = "Sign out";
  $("start").disabled = false;
  log("Signed in", { actor: session.actor });
});
graffiti.sessionEvents.addEventListener("logout", event => {
  if (event.detail.error) { report("Sign-out", event.detail.error); return; }
  if (event.detail.actor !== session?.actor) return;
  session = undefined;
  $("identity").textContent = "Signed out. Viewing public streams.";
  $("login").textContent = "Sign in";
  $("start").disabled = true;
  for (const publication of publications.values()) void publication.stop().catch(error => report("Stop sharing", error));
});
graffiti.sessionEvents.addEventListener("initialized", event => {
  if (event.detail?.error) report("Restore sign-in", event.detail.error);
});

function card(container, title) {
  const element = document.createElement("article");
  const heading = document.createElement("h2"); heading.textContent = title;
  const video = document.createElement("video");
  video.controls = true; video.autoplay = true; video.muted = true; video.playsInline = true;
  video.width = 640; video.height = 360;
  const status = document.createElement("p"); status.textContent = "Connecting…";
  const actions = document.createElement("div"); actions.className = "row";
  element.append(heading, video, status, actions); $(container).append(element);
  return { element, video, status, actions };
}
function button(parent, label, action) {
  const element = document.createElement("button"); element.textContent = label;
  element.onclick = () => action().catch(error => report(label, error));
  parent.append(element);
}

$("start").onclick = async () => {
  const writer = session;
  const cancelled = () => writer !== session || $("login").disabled;
  if (!writer || cancelled()) return;
  $("start").disabled = true;
  $("error").textContent = "";
  const mode = $("mode").value;
  let input, publication, view;
  try {
    input = mode === "screen"
      ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
      : await navigator.mediaDevices.getUserMedia({ audio: mode !== "camera", video: mode === "audio" ? false : {
        width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 15 },
      } });
    if (cancelled()) return;
    const label = $("label").value.trim() || $("mode").selectedOptions[0].textContent;
    view = card("local", `You — ${label}`);
    view.video.srcObject = input;
    await view.video.play();
    if (cancelled()) return;
    publication = postStream(graffiti, input, { channels: [channel], value: { label, instance: run } }, writer);
    publications.set(publication.id, publication);
    view.status.textContent = "Sharing · local preview muted";
    button(view.actions, "Stop sharing", () => publication.stop());
    log("Sharing", { id: publication.id, mode });
    void publication.done.catch(error => report("Publishing", error)).finally(() => {
      input.getTracks().forEach(track => track.stop());
      publications.delete(publication.id); view.element.remove();
      log("Sharing ended", { id: publication.id });
    });
  } catch (error) {
    await publication?.stop().catch(() => {});
    report("Start sharing", error);
  } finally {
    if (!publication) {
      input?.getTracks().forEach(track => track.stop());
      view?.element.remove();
    }
    $("start").disabled = !session || $("login").disabled;
  }
};

async function receive(source) {
  const view = card("remote", `${source.object.value.label || "Live stream"} — ${source.object.actor}`);
  const receiver = source.receive();
  const state = { view, receiver };
  receivers.set(source.id, state);
  try {
    const stream = await receiver.stream;
    view.video.srcObject = stream;
    view.status.textContent = "Live · use the media controls to enable sound";
    void view.video.play().catch(() => { view.status.textContent = "Press play to begin"; });
    button(view.actions, "Enable sound", async () => { view.video.muted = false; await view.video.play(); });
    log("Receiving", { id: source.id, tracks: stream.getTracks().map(track => track.kind) });
    await receiver.done;
  } catch (error) {
    // A deliberate stop can reject the pending stream before tracks are ready.
    if (receivers.get(source.id) === state) report("Receiving", error);
  } finally {
    view.video.srcObject = null;
    view.element.remove();
    if (receivers.get(source.id) === state) receivers.delete(source.id);
    log("Receiver ended", { id: source.id });
  }
}
function stopReceiving(id) {
  const state = receivers.get(id);
  if (!state) return;
  receivers.delete(id);
  void state.receiver.stop().catch(error => report("Stop receiving", error));
}
async function listen() {
  const discovery = discoverStreams(graffiti, [channel], {});
  $("listening").textContent = "Listening for public streams and connecting to peers…";
  $("watch").textContent = "Stop watching";
  $("watch").onclick = () => discovery.return().catch(error => report("Stop discovery", error));
  try {
    for await (const result of discovery) {
      if (result.error) { report("Discovery", result.error); continue; }
      if (result.tombstone) { stopReceiving(result.id); continue; }
      if (result.object.value.instance !== run && !receivers.has(result.id)) void receive(result);
    }
  } finally {
    // Closing discovery leaves existing receivers independent. This viewer stops them too.
    for (const id of receivers.keys()) stopReceiving(id);
    $("listening").textContent = "Watching stopped. You can still share.";
    $("watch").textContent = "Watch streams";
    $("watch").onclick = startWatching;
  }
}
function startWatching() {
  void listen().catch(error => report("Discovery", error));
}
startWatching();

setInterval(() => {
  $("connections").textContent = `WebRTC: ${[...peers].map(peer => peer.connectionState).join(", ") || "no connections yet"}`;
  $("traffic").textContent = `${traffic.frames} frames posted, ${Math.round(traffic.bytes / 1024)} KB, ${pending.size} awaiting deletion; longest lifetime ${traffic.maxLifetimeMs} ms.`;
  $("persistence").textContent = `Storage attempts: ${uploads.audio} audio, ${uploads.video} video, ${uploads.announcements} announcements, ${uploads.other} other (including peer identity proofs).`;
  for (const { view } of receivers.values()) {
    if (!view.video.paused) view.status.textContent = `Live · ${view.video.getVideoPlaybackQuality?.().totalVideoFrames ?? "?"} presented frames · ${view.video.muted ? "muted" : "sound on"}`;
  }
}, 1000);
$("copy-link").onclick = () => navigator.clipboard.writeText(location.href).catch(error => report("Copy link", error));
$("copy-log").onclick = () => navigator.clipboard.writeText(JSON.stringify({
  version, run, browser: navigator.userAgent, traffic, uploads, pending: pending.size,
  connections: [...peers].map(peer => ({ state: peer.connectionState, ice: peer.iceConnectionState })), entries,
}, null, 2)).then(() => { $("copy-log").textContent = "Copied"; }).catch(error => report("Copy diagnostics", error));
log("Page opened", { version, secureContext: isSecureContext });
