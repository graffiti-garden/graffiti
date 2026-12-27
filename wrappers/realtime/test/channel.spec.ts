import { expect, test, vi } from "vitest";
import type { start } from "./peer.js";
import type { Change } from "../src/channel.js";

type TestPeer = ReturnType<typeof start>;
async function peerFactory() {
  // A frame has its own Trystero client, like a separate browser/device.
  const frame = document.createElement("iframe");
  frame.src = "/test/peer.html";
  document.body.append(frame);
  await vi.waitFor(() => expect(Reflect.get(frame.contentWindow!, "testPeer")).toBeDefined());
  const peers: TestPeer[] = [];
  return {
    start(...args: Parameters<typeof start>): TestPeer {
      const peer = Reflect.get(frame.contentWindow!, "testPeer").start(...args);
      peers.push(peer);
      return peer;
    },
    crash() { peers.length = 0; frame.remove(); },
    async close() { await Promise.all(peers.map(peer => peer.room.close())); frame.remove(); },
  };
}

test("joining after a page closes deletes its proof while preserving another live page's proof", async () => {
  const factories = await Promise.all([peerFactory(), peerFactory(), peerFactory()]);
  const actor = "did:example:alice", session = { actor };
  const channel = crypto.randomUUID(), database = `realtime-${channel}`;
  const old = factories[0].start(database, channel, [actor]);
  const live = factories[1].start(database, channel, [actor]);
  try {
    const oldProof = await old.proof(actor), liveProof = await live.proof(actor);
    factories[0].crash(); // No room.close(), like a refresh or terminated tab.
    const next = factories[2].start(database, channel, [actor]);
    const nextProof = await next.proof(actor);
    await vi.waitFor(async () => {
      await expect(next.graffiti.get(oldProof, {}, session)).rejects.toMatchObject({ name: "GraffitiErrorNotFound" });
    });
    expect((await next.graffiti.get(liveProof, {}, session)).url).toBe(liveProof.url);
    expect((await next.graffiti.get(nextProof, {}, session)).url).toBe(nextProof.url);
  } finally { await Promise.all(factories.map(factory => factory.close())); }
});

test("failed proof cleanup does not block joining and can be retried on the next join", async () => {
  const factories = await Promise.all([peerFactory(), peerFactory(), peerFactory()]);
  const actor = "did:example:alice", session = { actor };
  const channel = crypto.randomUUID(), database = `realtime-${channel}`;
  const old = factories[0].start(database, channel, [actor]);
  try {
    const oldProof = await old.proof(actor);
    factories[0].crash();
    const next = factories[1].start(database, channel, [actor]);
    const remove = vi.spyOn(next.graffiti, "delete").mockRejectedValueOnce(new Error("Offline during cleanup"));
    const nextProof = await next.proof(actor);
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    expect((await next.graffiti.get(oldProof, {}, session)).url).toBe(oldProof.url);
    expect((await next.graffiti.get(nextProof, {}, session)).url).toBe(nextProof.url);
    await factories[1].close();
    const retry = factories[2].start(database, channel, [actor]);
    await retry.proof(actor);
    await vi.waitFor(async () => {
      await expect(retry.graffiti.get(oldProof, {}, session)).rejects.toMatchObject({ name: "GraffitiErrorNotFound" });
    });
  } finally { await Promise.all(factories.map(factory => factory.close())); }
});

test("Nostr peers share public data anonymously and authenticate multiple actors on one connection", async () => {
  const factories = await Promise.all([peerFactory(), peerFactory()]);
  const channel = crypto.randomUUID(), database = `realtime-${channel}`;
  const author = factories[0].start(database, channel, ["did:example:alice"]);
  const reader = factories[1].start(database, channel, [], true);
  const value = { parts: [new Blob([Uint8Array.of(0, 255)])] };
  const publicChange: Change = { object: { url: "test:public", actor: "did:example:alice",
    channels: [channel, "hidden"], value } };
  // Like an ongoing stream, send future updates while connection/authentication
  // completes. Updates sent before then are deliberately not replayed.
  async function deliver(change: Change) {
    await vi.waitFor(() => {
      author.room.send(change);
      expect(reader.received.some(entry => entry.change.object.url === change.object.url &&
        entry.change.tombstone === change.tombstone), JSON.stringify([author.errors, reader.errors])).toBe(true);
    }, { timeout: 30_000, interval: 50 });
  }
  try {
    await deliver(publicChange);
    expect(reader.received[0].recipient).toBe(null);
    const received = reader.received[0].change.object;
    expect(received.channels).toEqual([channel]);
    const [bytes] = (received.value as typeof value).parts;
    expect(new Uint8Array(await bytes.arrayBuffer())).toEqual(Uint8Array.of(0, 255));
    expect(Object.keys(author.transport.getPeers())).toHaveLength(1);
    reader.room.authenticate({ actor: "did:example:bob" });
    reader.room.authenticate({ actor: "did:example:carol" });
    const privateChange: Change = { object: { ...publicChange.object, url: "test:private",
      allowed: ["did:example:bob", "did:example:unconnected"] } };
    await deliver(privateChange);
    const privateEntries = reader.received.filter(({ change }) => change.object.url === "test:private");
    expect(privateEntries.length).toBeGreaterThan(0);
    for (const entry of privateEntries) {
      expect(entry.recipient).toBe("did:example:bob");
      expect(entry.change.object.allowed).toEqual(["did:example:bob"]);
    }
    await expect(reader.graffiti.get("test:private", {}, { actor: "did:example:bob" })).rejects.toMatchObject({ name: "GraffitiErrorNotFound" });
    await deliver({ ...privateChange, tombstone: true });

    // Both peers know the actor proofs, but only the author has this object's body.
    const large: Change = { object: { ...publicChange.object, url: "test:large",
      value: { bytes: new Blob([new Uint8Array(64 * 1024)]) } } };
    const size = await reader.graffiti.sizeOf({ ...large.object, channels: [channel] });
    await vi.waitFor(() => {
      author.room.send(large);
      expect(reader.notices.at(-1)?.url).toBe(large.object.url);
    });
    expect(reader.received.some(entry => entry.change.object.url === large.object.url)).toBe(false);
    const notice = reader.notices.at(-1)!;
    expect(notice.fits([channel], size - 1)).toBe(false);
    expect(notice.fits([channel], size)).toBe(true);
    const fetched = await notice.read();
    expect((fetched?.value as { bytes: Blob }).bytes.size).toBe(64 * 1024);
    expect(Object.keys(author.transport.getPeers())).toHaveLength(1);
  } finally { await Promise.all(factories.map(factory => factory.close())); }
});

test("scale routes restricted objects without exposing them to other peers", async () => {
  const factories = await Promise.all(Array.from({ length: 9 }, () => peerFactory()));
  const channel = crypto.randomUUID(), database = `realtime-${channel}`;
  const peers = factories.map((factory, i) => factory.start(database, channel, [`did:example:peer${i}`]));
  let publishing: ReturnType<typeof setInterval> | undefined;
  try {
    let sender = 0, target = "";
    await vi.waitFor(() => {
      for (let i = 0; i < peers.length; i++) for (const [id, peer] of Object.entries(peers[i].transport.getPeers())) {
        if (!(peer as { direct: boolean }).direct) { sender = i; target = id; return; }
      }
      throw new Error("Waiting for a multi-hop route");
    }, { timeout: 30_000 });
    const identities = await Promise.all(peers.map(peer => peer.transport.getSelf()));
    const recipient = identities.findIndex(identity => identity.peerId === target);
    const change: Change = { object: { url: "test:scaled-private", actor: `did:example:peer${sender}`,
      channels: [channel], allowed: [`did:example:peer${recipient}`], value: { x: 1 } } };
    publishing = setInterval(() => peers[sender].room.send(change), 50);
    await vi.waitFor(() => expect(peers[recipient].received.some(entry => entry.change.object.url === change.object.url), JSON.stringify(peers.map(peer => peer.errors))).toBe(true), { timeout: 15_000 });
    for (let i = 0; i < peers.length; i++) if (i !== sender && i !== recipient) expect(peers[i].received).toEqual([]);
    expect(peers.flatMap(peer => peer.errors)).toEqual([]);
  } finally {
    clearInterval(publishing);
    await Promise.all(factories.map(factory => factory.close()));
  }
});
