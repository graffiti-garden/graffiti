import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  type GraffitiObjectBase,
  type Graffiti,
  type GraffitiObject,
  type GraffitiObjectStream,
  type GraffitiReadOptions,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import {
  cloneGraffitiData,
  compileGraffitiObjectSchema,
  maskGraffitiObject,
  fitsMaxSize,
  DEFAULT_DISCOVER_MAX_SIZE,
  normalizeGraffitiReadOptions,
  unpackObjectUrl,
} from "@graffiti-garden/api/utilities";
import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import { Channel, type Change, type Notice, type GraffitiRealtimeOptions } from "./channel.js";
export type { GraffitiRealtimeOptions } from "./channel.js";

const ACTIVE_INTERVAL = 1000;
const LIVE_WINDOW = 5000;
const STORAGE_POLL_INTERVAL = 20_000;
const MAX_LIVE_ENTRIES = 1024;
type Entry = Change<GraffitiObjectBase | Notice> & {
  sequence: number;
  received: number;
};
type Subscription = { finished: number; pending: number; limits: number[]; lastLimit: number; room?: Channel };
type View = {
  entries: Map<string, Entry>;
  // A cursor older than this has lost changes from the bounded live window.
  expiredThrough: number;
  changed: ReturnType<typeof Promise.withResolvers<void>>;
  error?: Error;
};
type Cursor = {
  realtime: 1;
  instance: string;
  channels: string[];
  schema: JSONSchema;
  actor: string | null;
  sequence: number;
  storage: string;
  storageRead: number;
  // Absent for storage-only discovery: its cursor must not expire with a room.
  expires?: number;
};

/**
 * Add live peer delivery to a Graffiti implementation. The underlying
 * implementation owns persistence and flush; applications use the usual API.
 * Frequent activity opens a room per channel. Live history and idle rooms expire;
 * ordinary reads keep the underlying implementation's cursor lifetime.
 * Anonymous readers can participate. Runtimes without WebRTC use storage alone.
 */
// @ts-ignore JSON schema inference exceeds TypeScript's structural comparison depth.
export class GraffitiRealtime extends GraffitiRuntimeTypes {
  private views = new Map<string | null, View>();
  private connections = new Map<string, Subscription>();
  // A delete's channels are unknown until the underlying operation returns.
  private deleting = 0;
  private sequence = 0;
  private instance = crypto.randomUUID();
  private closed = false;
  private timer?: ReturnType<typeof setInterval>;
  private logoutListener = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (detail?.error) return;
    const view = this.views.get(detail?.actor);
    if (!view) return;
    this.views.delete(detail.actor);
    view.entries.clear();
    this.wake(view);
    for (const subscription of this.connections.values()) subscription.room?.forget(detail.actor);
  };

  constructor(graffiti: Graffiti, private readonly options: GraffitiRealtimeOptions = {}) {
    super(graffiti);
    this.options = structuredClone(options);
    this.sessionEvents.addEventListener("logout", this.logoutListener);
  }

  post: Graffiti["post"] = async (input, session) => {
    const activity = this.subscribe(input.channels, { session });
    try {
      const object = await this.graffiti.post(input, session);
      this.send({ object });
      return object;
    } finally {
      activity?.finish();
    }
  };

  delete: Graffiti["delete"] = async (url, session) => {
    const started = Date.now();
    // Keep activity until storage tells us which channels the deletion affects.
    this.deleting++;
    try {
      const object = await this.graffiti.delete(url, session);
      this.subscribe(object.channels, { session }, started)?.finish();
      this.send({ object, tombstone: true });
      return object;
    } finally {
      this.deleting--;
    }
  };

  get = async <Schema extends JSONSchema>(
    ...[url, schema, options]: Parameters<typeof Graffiti.prototype.get<Schema>>
  ): Promise<GraffitiObject<Schema>> => {
    const { session, refresh = false, maxSize } = normalizeGraffitiReadOptions(options);
    if (refresh) return this.graffiti.get<Schema>(url, schema, options);
    const view = this.views.get(session?.actor ?? null);
    const publicView = this.views.get(null);
    if (view) this.trim(view);
    if (publicView && publicView !== view) this.trim(publicView);
    const objectUrl = unpackObjectUrl(url);
    const own = view?.entries.get(objectUrl);
    const publicEntry = publicView?.entries.get(objectUrl);
    const entry = own ?? (publicEntry?.object.actor !== session?.actor ? publicEntry : undefined);
    if (entry) {
      const object = entry.tombstone ? null : await this.readEntry(entry, [], session?.actor, maxSize ?? Infinity);
      if (object === null) throw new GraffitiErrorNotFound("Object not found");
      if (object) {
        const validate = await compileGraffitiObjectSchema(schema);
        if (!validate(object)) throw new GraffitiErrorSchemaMismatch("Object does not match the supplied schema");
        return structuredClone(object);
      }
      // If the peer is gone, the object may still be available in storage.
    }
    return this.graffiti.get<Schema>(url, schema, options);
  };

  discover: Graffiti["discover"] = (channels, schema, options) =>
    this.discoverCombined(channels, schema, normalizeGraffitiReadOptions(options));

  continueDiscover = <Schema extends JSONSchema>(
    cursor: string, options?: GraffitiReadOptions | GraffitiSession | null,
  ): GraffitiObjectStream<Schema> => this.continueCombined<Schema>(cursor, options);

  /** Release the rooms and actor proofs; accepted writes remain with storage. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.sessionEvents.removeEventListener("logout", this.logoutListener);
    for (const view of this.views.values()) { view.entries.clear(); this.wake(view); }
    this.views.clear();
    const rooms = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(rooms.map(connection => connection.room?.close()));
  }

  private report = (error: unknown) => {
    const message = error instanceof Error ? error : new Error(String(error));
    for (const view of this.views.values()) {
      view.error = message;
      this.wake(view);
    }
  };

  private subscribe(channels: string[], { session, maxSize }: GraffitiReadOptions, started = Date.now()) {
    if (this.closed || !channels.length || typeof RTCPeerConnection === "undefined") return;
    this.sweep(started);
    const view = this.getView(session?.actor ?? null);
    const subscriptions: Subscription[] = [];
    for (const channel of new Set(channels)) {
      const previous = this.connections.get(channel);
      const subscription = previous ?? { finished: started, pending: 0, limits: [], lastLimit: DEFAULT_DISCOVER_MAX_SIZE };
      this.connections.set(channel, subscription);
      if (maxSize !== undefined) {
        subscription.limits.push(maxSize);
        subscription.lastLimit = maxSize;
      }
      // Measure idle time after completion, not time awaiting storage. For a
      // delete, `started` can precede another operation's completion.
      if (!subscription.room && previous &&
          (subscription.pending || started - subscription.finished <= ACTIVE_INTERVAL)) {
        try {
          subscription.room = new Channel(this.graffiti, channel,
            (change, recipient) => {
              const view = this.views.get(recipient);
              if (view) this.remember(view, change);
            },
            this.report,
            this.options,
            this.localBody,
          );
        } catch (error) {
          // Connection setup must not prevent an underlying write.
          this.report(error);
        }
      }
      this.updateLimit(subscription);
      if (session) subscription.room?.authenticate(session);
      subscription.pending++;
      subscriptions.push(subscription);
    }
    this.timer ??= setInterval(() => this.sweep(Date.now()), ACTIVE_INTERVAL);
    return {
      view,
      finish: () => {
        for (const subscription of subscriptions) {
          if (maxSize !== undefined) {
            subscription.limits.splice(subscription.limits.indexOf(maxSize), 1);
            this.updateLimit(subscription);
          }
          subscription.pending--;
          subscription.finished = Date.now();
        }
      },
    };
  }

  private updateLimit(subscription: Subscription) {
    // Between polls, keep receiving at the most recent discovery limit.
    subscription.room?.setMaxSize(subscription.limits.length
      ? Math.max(...subscription.limits) : subscription.lastLimit);
  }

  private localBody = (actor: string, url: string, tombstone?: true) => {
    const entry = this.views.get(actor)?.entries.get(url);
    if (entry && entry.received > Date.now() - LIVE_WINDOW &&
        entry.tombstone === tombstone && "value" in entry.object) return entry.object;
  };

  private trim(view: View, now = Date.now()) {
    // Entries stay ordered by their last change, so pruning stops at the first
    // current entry. Deletions need only this window, not a permanent tombstone.
    for (const [url, entry] of view.entries) {
      if (entry.received > now - LIVE_WINDOW && view.entries.size <= MAX_LIVE_ENTRIES) break;
      view.entries.delete(url);
      view.expiredThrough = Math.max(view.expiredThrough, entry.sequence);
    }
  }

  private getView(actor: string | null) {
    let view = this.views.get(actor);
    if (!view) {
      view = { entries: new Map(), expiredThrough: 0, changed: Promise.withResolvers<void>() };
      this.views.set(actor, view);
    }
    // Every instance retains the public view separately from its session views.
    if (actor !== null) this.getView(null);
    return view;
  }

  private sweep(now: number) {
    for (const view of this.views.values()) this.trim(view, now);
    if (this.deleting) return;
    for (const [channel, subscription] of this.connections) {
      if (subscription.pending || now - subscription.finished <= (subscription.room ? LIVE_WINDOW : ACTIVE_INTERVAL)) continue;
      this.connections.delete(channel);
      void subscription.room?.close().catch(console.error);
    }
    if (!this.connections.size) {
      for (const view of this.views.values()) { view.entries.clear(); this.wake(view); }
      this.views.clear();
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private wake(view: View) {
    const changed = view.changed;
    view.changed = Promise.withResolvers<void>();
    changed.resolve();
  }

  /** Merge channel views and suppress stale snapshots within the live window. */
  private remember(view: View, change: Change<GraffitiObjectBase | Notice>) {
    this.trim(view);
    const { object } = change;
    const previous = view.entries.get(object.url);
    if (previous && previous.object.actor !== object.actor) return;
    // Keep a body once we've received it, even if another room sends only a notice.
    const source = previous && "value" in previous.object ? previous.object : object;
    const channels = previous
      ? [...new Set([...previous.object.channels, ...object.channels])]
      : object.channels;
    const tombstone = previous?.tombstone || change.tombstone;
    if (previous && previous.tombstone === tombstone &&
        ("value" in previous.object) === ("value" in source) &&
        channels.length === previous.object.channels.length) return;
    view.entries.delete(object.url);
    view.entries.set(object.url, {
      object: { ...source, channels }, tombstone,
      sequence: ++this.sequence,
      received: Date.now(),
    });
    this.trim(view);
    this.wake(view);
    if (view === this.views.get(null)) {
      for (const other of this.views.values()) if (other !== view) this.wake(other);
    }
  }

  // null means over the limit. An unavailable peer leaves the read to storage.
  private async readEntry(entry: Entry, channels: string[], actor: string | undefined, maxSize: number) {
    if ("read" in entry.object) {
      const notice = entry.object;
      const object = await notice.read(channels, maxSize, entry.tombstone);
      if (!object) return object;
      entry.object = object.actor === actor ? object : { ...object, channels: notice.channels };
    }
    const object = maskGraffitiObject(entry.object, channels, actor);
    return await fitsMaxSize(object, maxSize) ? object : null;
  }

  private send(change: Change) {
    try {
      const rooms = change.object.channels.flatMap(channel => this.connections.get(channel)?.room ?? []);
      if (!rooms.length) return;
      // Callers own the returned object; only live writes need a private copy.
      change = cloneGraffitiData(change);
      for (const room of rooms) room.send(change);
    } catch (error) {
      // The underlying write was accepted even if realtime setup failed.
      this.report(error);
    }
  }

  private async *continueCombined<Schema extends JSONSchema>(
    cursor: string, options?: GraffitiReadOptions | GraffitiSession | null,
  ): GraffitiObjectStream<Schema> {
    let parsed: Cursor;
    try {
      parsed = JSON.parse(cursor);
      if (parsed.realtime !== 1 ||
          !Array.isArray(parsed.channels) ||
          !parsed.channels.every(channel => typeof channel === "string") ||
          typeof parsed.storage !== "string" ||
          !Number.isFinite(parsed.storageRead) ||
          !Number.isSafeInteger(parsed.sequence) ||
          (parsed.expires !== undefined && !Number.isFinite(parsed.expires))) {
        throw new Error();
      }
    } catch { throw new GraffitiErrorCursorExpired("Invalid realtime cursor"); }
    const normalized = normalizeGraffitiReadOptions(options);
    if (parsed.actor !== (normalized.session?.actor ?? null)) {
      throw new GraffitiErrorForbidden("Cursor belongs to another session");
    }
    if (parsed.expires !== undefined && (parsed.instance !== this.instance || parsed.expires <= Date.now())) {
      throw new GraffitiErrorCursorExpired("Live discovery expired; restart discovery");
    }
    return yield* this.discoverCombined(parsed.channels, parsed.schema as Schema, normalized, parsed);
  }

  private async *discoverCombined<Schema extends JSONSchema>(
    channels: string[], schema: Schema, options: GraffitiReadOptions, cursor?: Cursor,
  ): GraffitiObjectStream<Schema> {
    const validate = await compileGraffitiObjectSchema(schema);
    const maxSize = options.maxSize ?? DEFAULT_DISCOVER_MAX_SIZE;
    const activity = this.subscribe(channels, { session: options.session, maxSize });
    const subscribed = activity?.view;
    const view = channels.some(channel => this.connections.get(channel)?.room) ? subscribed : undefined;
    const publicView = view && this.views.get(null);
    // Only defer storage when every requested channel has a live subscription.
    const active = !this.closed && channels.length > 0 && channels.every(channel =>
      this.connections.get(channel)?.room);
    let sequence = cursor?.expires !== undefined ? cursor.sequence : Math.max(view?.expiredThrough ?? 0, publicView?.expiredThrough ?? 0);
    const deferStorage = active && cursor?.expires !== undefined &&
      Date.now() - cursor.storageRead < STORAGE_POLL_INTERVAL;
    const storageRead = deferStorage ? cursor.storageRead : Date.now();
    let iterator: GraffitiObjectStream<Schema> | undefined;
    const seen = new Map<string, boolean>();
    const alreadySeen = (url: string, tombstone: boolean) => {
      if (!view) return false;
      if (seen.get(url) === tombstone) return true;
      seen.set(url, tombstone);
      // A slow storage page must not accumulate the whole call's live history.
      if (seen.size > MAX_LIVE_ENTRIES) seen.delete(seen.keys().next().value!);
      return false;
    };
    let storageReady = false;
    const readStorage = () => {
      // During storage backoff, finish a paced live page with the same storage
      // cursor. Autopoll can continue immediately without issuing another query.
      storageReady = false;
      const result = iterator?.next() ?? Promise.resolve({ done: true as const, value: { cursor: cursor!.storage } });
      const next = result.then(async result => {
        // Pace empty continuations without delaying live delivery: changes can
        // still wake the loop while this finite storage page finishes.
        if (result.done && view) await new Promise(resolve => setTimeout(resolve, 50));
        return result;
      }).finally(() => {
        storageReady = true;
        if (view) this.wake(view);
      });
      // A storage request can fail while the consumer is paused at a yield.
      void next.catch(() => {});
      return next;
    };
    try {
      if (!deferStorage) {
        iterator = cursor
          ? this.graffiti.continueDiscover<Schema>(cursor.storage, options)
          : this.graffiti.discover(channels, schema, options);
      }
      let next = readStorage();
      while (true) {
        if (view) {
          this.trim(view);
          if (publicView) this.trim(publicView);
          if (sequence < Math.max(view.expiredThrough, publicView?.expiredThrough ?? 0)) throw new GraffitiErrorCursorExpired("Live discovery fell behind; restart discovery");
        }
        const changed = view?.changed.promise;
        const through = this.sequence;
        if (subscribed?.error) {
          const error = subscribed.error;
          delete subscribed.error;
          yield { error, origin: "graffiti:realtime" };
        }
        for (const entry of this.visibleEntries(view, publicView, options.session?.actor)) {
          if (entry.sequence <= sequence || entry.sequence > through) continue;
          const matched = entry.object.channels.filter(channel => channels.includes(channel));
          if (!matched.length || schema === false) continue;
          const object = await this.readEntry(entry, matched, options.session?.actor, maxSize);
          if (!object || !validate(object) || alreadySeen(object.url, entry.tombstone === true)) continue;
          yield entry.tombstone ? { object: structuredClone(object), tombstone: true } : { object: structuredClone(object) };
        }
        sequence = through;
        // Keep receiving live changes while a finite storage page is in flight.
        // One completion callback per storage request. Repeated Promise.race
        // would retain a callback for every frame until that request finishes.
        if (changed && !storageReady) {
          await changed;
          continue;
        }
        const result = await next;
        if (result.done) {
          return { cursor: JSON.stringify({
            realtime: 1,
            instance: this.instance,
            channels,
            schema,
            actor: options.session?.actor ?? null,
            sequence,
            storage: result.value.cursor,
            storageRead,
            ...(view ? { expires: Date.now() + LIVE_WINDOW } : {}),
          } satisfies Cursor) };
        }
        next = readStorage();
        const entry = result.value;
        if (entry.error) { yield entry; continue; }
        const url = entry.object.url;
        const publicEntry = publicView?.entries.get(url);
        if (entry.tombstone) {
          if (view?.entries.has(url)) this.remember(view, entry);
          if (publicView && publicView !== view && publicEntry)
            this.remember(publicView, { object: publicEntry.object, tombstone: true });
        }
        if ((view?.entries.get(url) ?? publicEntry)?.tombstone && !entry.tombstone) continue;
        if (alreadySeen(url, entry.tombstone === true)) continue;
        yield entry;
      }
    } finally {
      try {
        await iterator?.return({ cursor: "" });
      } finally {
        activity?.finish();
      }
    }
  }

  private *visibleEntries(view?: View, publicView?: View, actor?: string) {
    // A signed-in reader prefers its private view. Its own public objects must
    // come from that view or storage, which have the author's full channel list.
    if (publicView !== view) for (const entry of publicView?.entries.values() ?? []) {
      if (entry.object.actor !== actor && !view?.entries.has(entry.object.url)) yield entry;
    }
    yield* view?.entries.values() ?? [];
  }
}
