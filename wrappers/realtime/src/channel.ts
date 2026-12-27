import {
  GraffitiObjectJSONSchema,
  type Graffiti,
  type GraffitiObjectBase,
  type GraffitiSession,
} from "@graffiti-garden/api";
import {
  byteArraysToBlobs,
  graffitiToCBOR,
  compileGraffitiObjectSchema,
  isActorAllowedGraffitiObject,
  maskGraffitiObject,
  objectSize,
  DEFAULT_DISCOVER_MAX_SIZE,
} from "@graffiti-garden/api/utilities";
import { decode, encode } from "@ipld/dag-cbor";
import { joinRoom, scale } from "@trystero-p2p/nostr";
import { deleteAbandonedProofs, deleteProof, retainProof } from "./proofs.js";

export type Change<T = GraffitiObjectBase> = { object: T; tombstone?: true };
type Metadata = { url: string; actor: string; size: number; tombstone?: true };
type Message = (Change | Metadata) & { recipient: string | null };
export type Notice = Pick<GraffitiObjectBase, "url" | "actor" | "channels"> & {
  peer: object;
  sizeFor: (channels: string[]) => number;
  read: (channels: string[], maxSize: number, tombstone?: true) => Promise<GraffitiObjectBase | null | undefined>;
};
type Subscription = { proofs: string[]; maxSize: number | null };
type BodyRequest = Omit<Metadata, "size"> & { recipient: string | null };
type Packet = { object: GraffitiObjectBase; size: Promise<number>; body?: Promise<Uint8Array>; notice?: Uint8Array };

export function validLimit(limit: unknown): limit is number | null {
  return limit === null || (typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0);
}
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
  maxSize?: number;
  syncing: boolean;
  needsSync: boolean;
  sending: boolean;
};
const protocol = "graffiti-wrapper-realtime/v4";

/** One channel's transport and actor proofs, owned by one realtime wrapper. */
export class Channel {
  private transport;
  private subscriptions;
  private changes;
  private bodies;
  private maxSize = DEFAULT_DISCOVER_MAX_SIZE;
  private bindings = new Map<string, Promise<Proof>>();
  private peers = new Map<string, Peer>();
  private closed = false;
  private validate = compileGraffitiObjectSchema(GraffitiObjectJSONSchema);

  constructor(
    private graffiti: Graffiti,
    private channel: string,
    private onChange: (change: Change<GraffitiObjectBase | Notice>, recipient: string | null) => void,
    private onError: (error: unknown) => void,
    options: GraffitiRealtimeOptions,
    private lookup: (actor: string, url: string, tombstone?: true) => GraffitiObjectBase | undefined,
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
    this.subscriptions = this.transport.makeAction<Subscription, null>("subscribe", { kind: "request" });
    this.changes = this.transport.makeAction<Uint8Array>("objects");
    this.bodies = this.transport.makeAction<BodyRequest, Uint8Array | null>("body", { kind: "request" });
    void this.validate.catch(error => this.report(error));
    this.transport.onError(error => this.report(new Error(error.message, { cause: error })));
    this.subscriptions.onRequest(async ({ proofs: urls, maxSize }, { peerId }) => {
      const peer = this.peers.get(peerId);
      if (!peer || !validLimit(maxSize) || !Array.isArray(urls) || !urls.every(url => typeof url === "string")) return null;
      const proofs = new Map<string, string>();
      for (const url of new Set(urls)) {
        const actor = peer.proofs.get(url) ?? await this.verify(url, peerId, peer.userId);
        proofs.set(url, actor);
      }
      if (this.peers.get(peerId) !== peer) return null;
      peer.proofs = proofs;
      peer.maxSize = maxSize ?? Infinity;
      return null;
    });
    this.transport.onPeerJoin(({ peerId, userId }) => {
      const peer: Peer = { userId, proofs: new Map(), syncing: false, needsSync: false, sending: false };
      this.peers.set(peerId, peer);
      void this.syncSubscription(peerId, peer);
    });
    this.transport.onPeerLeave(({ peerId }) => this.peers.delete(peerId));
    this.changes.onMessage(async (bytes, { peerId }) => {
      try {
        const peer = this.peers.get(peerId);
        const isObject = await this.validate;
        // A disconnected or unauthenticated peer cannot supply an author.
        if (this.closed || !peer?.proofs.size || this.peers.get(peerId) !== peer) return;
        const message = decode<Message>(bytes);
        const { recipient, tombstone } = message;
        const actor = "object" in message ? message.object?.actor : message.actor;
        if (![...peer.proofs.values()].includes(actor) ||
            (recipient !== null && !this.bindings.has(recipient)) ||
            (tombstone !== undefined && tombstone !== true)) return;
        if ("object" in message) {
          const { object } = message;
          if (!isObject(object) || !object.channels.includes(channel) ||
              !isActorAllowedGraffitiObject(object, recipient ? { actor: recipient } : null)) return;
          object.value = byteArraysToBlobs(object.value);
          this.receive({ object, ...(tombstone ? { tombstone } : {}) }, recipient);
        } else {
          const { url, size } = message;
          if (typeof url !== "string" || !Number.isSafeInteger(size) || size < 0) return;
          // Only the channel list changes between a room's notice and the caller's masked view.
          const channelBytes = encode([channel]).length;
          const sizeFor = (channels: string[]) =>
            recipient === actor ? size : size - channelBytes + encode(channels).length;
          let pending: Promise<GraffitiObjectBase | undefined> | undefined;
          const notice: Notice = {
            url, actor, channels: [channel], peer, sizeFor,
            read: async (channels, limit, deleted) => {
              if (limit !== Infinity && sizeFor(channels) > limit) return null;
              const request = { url, actor, recipient, ...(deleted ? { tombstone: deleted } : {}) };
              pending ??= this.requestBody(peerId, peer, request, sizeFor([]))
                .catch(() => undefined) // The sender may leave before the read.
                .finally(() => { pending = undefined; });
              return pending;
            },
          };
          this.onChange({ object: notice, tombstone }, recipient);
        }
      } catch (error) {
        this.report(error);
      }
    });
    this.bodies.onRequest(async (request, { peerId }) => {
      const { actor, url, recipient, tombstone } = request;
      const peer = this.peers.get(peerId);
      const object = this.lookup(actor, url, tombstone);
      if (!peer || !object || object.actor !== actor || !object.channels.includes(channel)) return null;
      const authorized = () => this.peers.get(peerId) === peer && this.bindings.has(actor) &&
        this.recipients({ object }, peer.proofs.values()).includes(recipient);
      if (!authorized()) return null;
      const body = await graffitiToCBOR(maskGraffitiObject(object, [], recipient));
      return authorized() ? body : null;
    });
  }

  private async requestBody(peerId: string, peer: Peer, request: BodyRequest, expectedBytes: number) {
    if (this.peers.get(peerId) !== peer) return;
    const bytes = await this.bodies.request(request, { target: peerId, timeoutMs: 5000 });
    const { actor, url, recipient } = request;
    const isObject = await this.validate;
    if (!bytes || bytes.length !== expectedBytes || this.peers.get(peerId) !== peer || ![...peer.proofs.values()].includes(actor) ||
        (recipient !== null && !this.bindings.has(recipient))) return;
    const object = decode<GraffitiObjectBase>(bytes);
    if (!isObject(object) || object.url !== url || object.actor !== actor ||
        !isActorAllowedGraffitiObject(object, recipient ? { actor: recipient } : null)) return;
    object.value = byteArraysToBlobs(object.value);
    return maskGraffitiObject(object, [], recipient);
  }

  setMaxSize(maxSize: number) {
    if (this.maxSize === maxSize) return;
    this.maxSize = maxSize;
    for (const [id, peer] of this.peers) void this.syncSubscription(id, peer);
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
      for (const [id, peer] of this.peers) void this.syncSubscription(id, peer);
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
    for (const [id, peer] of this.peers) void this.syncSubscription(id, peer);
    return cleanup;
  }

  private async syncSubscription(peerId: string, peer: Peer) {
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
        await this.subscriptions.request({
          proofs: proofs.map(({ object }) => object.url),
          maxSize: this.maxSize === Infinity ? null : this.maxSize,
        }, { target: peerId, timeoutMs: 5000 });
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

  private async deliver(change: Change, peerId: string, peer: Peer, messages: Map<string | null, Packet>, noticeOnly: boolean) {
    if (peer.sending || peer.maxSize === undefined) return;
    peer.sending = true;
    try {
      // Author authentication is enforced on receipt. Only recipient proofs are
      // needed here, to avoid sending private data to an unauthenticated actor.
      const proofs = peer.proofs;
      for (const recipient of this.recipients(change, proofs.values())) {
        let packet = messages.get(recipient);
        if (!packet) {
          const object = maskGraffitiObject(change.object, [this.channel], recipient);
          if (recipient !== object.actor) object.channels = [this.channel];
          packet = { object, size: objectSize(object) };
          messages.set(recipient, packet);
        }
        const size = await packet.size;
        let bytes: Uint8Array | undefined;
        if (!noticeOnly && size <= peer.maxSize) {
          bytes = await (packet.body ??= graffitiToCBOR({ ...change, object: packet.object, recipient }));
        }
        if (!bytes || size > peer.maxSize) {
          bytes = packet.notice ??= encode({
            url: change.object.url, actor: change.object.actor, size, recipient,
            ...(change.tombstone ? { tombstone: true } : {}),
          });
        }
        if (this.peers.get(peerId) !== peer) return;
        if (recipient !== null && peer.proofs !== proofs && ![...peer.proofs.values()].includes(recipient)) continue;
        await this.changes.send(bytes, { target: peerId });
      }
    } catch (error) {
      this.report(error);
    } finally {
      peer.sending = false;
    }
  }

  send(change: Change, noticeOnly = false) {
    if (this.closed) return;
    // The backend already authenticated this write. Deliver its author view
    // locally even while the proof needed by remote peers is still publishing.
    const actors = [change.object.actor, ...this.bindings.keys()];
    for (const recipient of this.recipients(change, actors)) this.receive(change, recipient);
    // Peers with the same recipient view can share one encoded packet.
    const messages = new Map<string | null, Packet>();
    for (const [id, peer] of this.peers) void this.deliver(change, id, peer, messages, noticeOnly);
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
