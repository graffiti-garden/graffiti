import {
  GraffitiObjectJSONSchema,
  compileGraffitiObjectSchema,
  isActorAllowedGraffitiObject,
  maskGraffitiObject,
  type Graffiti,
  type GraffitiObjectBase,
  type GraffitiSession,
} from "@graffiti-garden/api";
import { joinRoom, scale } from "@trystero-p2p/nostr";
import { deleteAbandonedProofs, deleteProof, retainProof } from "./proofs.js";

export type Change = { object: GraffitiObjectBase; tombstone?: true };
type Message = Change & { recipient: string | null };
export interface GraffitiRealtimeOptions {
  /** Nostr signaling relays. Omit to use Trystero's public relays. */
  relayUrls?: string[];
  /** STUN/TURN servers. Omit to use Trystero's default STUN servers. */
  iceServers?: RTCIceServer[];
}

type Proof = { object: GraffitiObjectBase; remove: () => Promise<void> };
type Peer = {
  userId: string;
  proofs: Map<string, string>; // Proof URL -> verified actor.
  syncing: boolean;
  needsSync: boolean;
  sending: boolean;
};
const protocol = "graffiti-wrapper-realtime/v2";

/** One channel's transport and actor proofs, owned by one realtime wrapper. */
export class Channel {
  private transport;
  private identities;
  private changes;
  private bindings = new Map<string, Promise<Proof>>();
  private peers = new Map<string, Peer>();
  private closed = false;

  constructor(
    private graffiti: Graffiti,
    private channel: string,
    private onChange: (change: Change, recipient: string | null) => void,
    private onError: (error: unknown) => void,
    options: GraffitiRealtimeOptions = {},
  ) {
    this.transport = joinRoom({
      appId: protocol,
      identity: "none",
      password: channel,
      use: [scale()],
      relayConfig: options.relayUrls ? { urls: options.relayUrls } : undefined,
      rtcConfig: options.iceServers ? { iceServers: options.iceServers } : undefined,
    }, `channel:${channel}`);
    // Acknowledgements let us retry failed proof lookups, without queuing data.
    this.identities = this.transport.makeAction<string[], null>("identities", { kind: "request" });
    this.changes = this.transport.makeAction<Message>("objects");
    const validate = compileGraffitiObjectSchema(GraffitiObjectJSONSchema);
    void validate.catch(error => this.report(error));
    this.transport.onError(error => this.report(new Error(error.message, { cause: error })));
    this.identities.onRequest(async (urls, { peerId }) => {
      const peer = this.peers.get(peerId);
      if (!peer || !Array.isArray(urls) || !urls.every(url => typeof url === "string")) return null;
      const proofs = new Map<string, string>();
      for (const url of new Set(urls)) {
        const actor = peer.proofs.get(url) ?? await this.verify(url, peerId, peer.userId);
        proofs.set(url, actor);
      }
      if (this.peers.get(peerId) !== peer) return null;
      peer.proofs = proofs;
      return null;
    });
    this.transport.onPeerJoin(({ peerId, userId }) => {
      const peer: Peer = { userId, proofs: new Map(), syncing: false, needsSync: false, sending: false };
      this.peers.set(peerId, peer);
      void this.syncIdentities(peerId, peer);
    });
    this.transport.onPeerLeave(({ peerId }) => this.peers.delete(peerId));
    this.changes.onMessage(async (message, { peerId }) => {
      try {
        const peer = this.peers.get(peerId);
        if (!peer || this.closed) return;
        const { recipient, ...change } = message;
        if (recipient !== null && typeof recipient !== "string") return;
        // Never trust a message's actor, recipient, or channel list merely
        // because it arrived over an encrypted connection.
        if (!(await validate)(change.object) ||
            ![...peer.proofs.values()].includes(change.object.actor) ||
            (recipient !== null && !this.bindings.has(recipient)) ||
            !change.object.channels.includes(channel) ||
            (change.tombstone !== undefined && change.tombstone !== true) ||
            !isActorAllowedGraffitiObject(change.object, recipient ? { actor: recipient } : null)) return;
        if (this.peers.get(peerId) === peer && !this.closed) this.receive(change, recipient);
      } catch (error) {
        this.report(error);
      }
    });
  }

  private recipients(change: Change, actors: Iterable<string>) {
    const restricted = Array.isArray(change.object.allowed);
    const recipients: (string | null)[] = restricted ? [] : [null];
    for (const actor of new Set(actors)) {
      // Public readers share one masked view. The author also gets its full view.
      if ((restricted || actor === change.object.actor) &&
          isActorAllowedGraffitiObject(change.object, { actor })) recipients.push(actor);
    }
    return recipients;
  }

  private report(error: unknown) {
    if (!this.closed) this.onError(error);
  }

  // Graffiti verifies ownership; the proof binds that actor to this connection.
  private async verify(url: string, peerId: string, userId: string) {
    const object = await this.graffiti.get(url, {
      properties: {
        value: {
          properties: {
            protocol: { const: protocol },
            channel: { const: this.channel },
            peerId: { const: peerId },
            userId: { const: userId },
          },
          required: ["protocol", "channel", "peerId", "userId"],
        },
      },
    });
    return object.actor;
  }

  authenticate(session: GraffitiSession) {
    if (this.closed || this.bindings.has(session.actor)) return;
    const proof = this.publish(session);
    this.bindings.set(session.actor, proof);
    // Cleanup is independent of connecting: a failed delete can be retried on
    // the next join, and other tabs' proofs remain protected by their locks.
    void deleteAbandonedProofs(this.graffiti, this.channel, session).catch(error => this.report(error));
    void proof.then(() => {
      for (const [id, peer] of this.peers) void this.syncIdentities(id, peer);
    }).catch(error => {
      if (this.bindings.get(session.actor) === proof) this.bindings.delete(session.actor);
      this.report(error);
    });
  }

  private async publish(session: GraffitiSession) {
    const graffiti = this.graffiti;
    const { peerId, userId } = await this.transport.getSelf();
    const object = await graffiti.post({ value: { protocol, channel: this.channel, peerId, userId }, channels: [] }, session);
    const release = await retainProof(object, this.channel).catch(error => {
      this.report(error);
      return () => {};
    });
    try {
      await graffiti.flush(object.url, session);
    } catch (error) {
      release();
      await deleteProof(graffiti, object.url, session).catch(() => {});
      throw error;
    }
    return {
      object,
      remove: async () => {
        release();
        await deleteProof(graffiti, object.url, session);
      },
    };
  }

  forget(actor: string) {
    const proof = this.bindings.get(actor);
    if (!proof) return;
    this.bindings.delete(actor);
    const cleanup = proof.then(proof => proof.remove()).catch(error => this.report(error));
    for (const [id, peer] of this.peers) void this.syncIdentities(id, peer);
    return cleanup;
  }

  private async syncIdentities(peerId: string, peer: Peer) {
    peer.needsSync = true;
    if (peer.syncing || this.closed) return;
    peer.syncing = true;
    // Coalesce changes while a proof is being published or verified. Failed
    // lookups retry only while this peer remains connected.
    while (!this.closed && this.peers.get(peerId) === peer && peer.needsSync) {
      peer.needsSync = false;
      try {
        const proofs = await Promise.all(this.bindings.values());
        if (this.closed || this.peers.get(peerId) !== peer) break;
        await this.identities.request(proofs.map(({ object }) => object.url), { target: peerId, timeoutMs: 5000 });
      } catch (error) {
        if (this.closed || this.peers.get(peerId) !== peer) break;
        this.report(error);
        peer.needsSync = true;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    peer.syncing = false;
  }

  private receive(change: Change, recipient: string | null) {
    this.onChange({ ...change, object: maskGraffitiObject(change.object, [this.channel], recipient) }, recipient);
  }

  private async deliver(change: Change, peerId: string, peer: Peer) {
    if (this.closed || this.peers.get(peerId) !== peer || peer.sending) return;
    peer.sending = true;
    try {
      // Author authentication is enforced on receipt. Only recipient proofs are
      // needed here, to avoid sending private data to an unauthenticated actor.
      for (const recipient of this.recipients(change, peer.proofs.values())) {
        const object = maskGraffitiObject(change.object, [this.channel], recipient);
        await this.changes.send({ object, tombstone: change.tombstone, recipient }, { target: peerId });
      }
    } catch (error) {
      this.report(error);
    } finally {
      peer.sending = false;
    }
  }

  send(change: Change) {
    if (this.closed) return;
    // The backend already authenticated this write. Deliver its author view
    // locally even while the proof needed by remote peers is still publishing.
    const actors = [change.object.actor, ...this.bindings.keys()];
    for (const recipient of this.recipients(change, actors)) this.receive(change, recipient);
    for (const [id, peer] of this.peers) void this.deliver(change, id, peer);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.peers.clear();
    await Promise.all([
      this.transport.leave(),
      ...[...this.bindings.keys()].map(actor => this.forget(actor)),
    ]);
  }
}
