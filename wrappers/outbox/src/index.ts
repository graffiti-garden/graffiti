import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  type Graffiti,
  type GraffitiLoginEvent,
  type GraffitiLogoutEvent,
  type GraffitiObject,
  type GraffitiObjectBase,
  type GraffitiObjectStream,
  type GraffitiPostObject,
  type GraffitiReadOptions,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import {
  cloneGraffitiData,
  compileGraffitiObjectSchema,
  isActorAllowedGraffitiObject,
  maskGraffitiObject,
  limitObjectSize,
  fitsMaxSize,
  normalizeGraffitiReadOptions,
  unpackObjectUrl,
} from "@graffiti-garden/api/utilities";
import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import { PublicationQueue } from "./publication-queue.js";
import { OutboxStore } from "./store.js";
import { UnloadWarning } from "./unload-warning.js";

/** Serializable publication data, including the object's final identity. */
export interface PreparedPost {
  object: GraffitiObjectBase;
}

// Backends may return an explicit undefined allowed list. CBOR requires omission.
function omitUndefinedAllowed<T extends PreparedPost>(data: T): T {
  if (data.object.allowed !== undefined || !("allowed" in data.object)) return data;
  const { allowed, ...object } = data.object;
  return { ...data, object };
}

export interface GraffitiOutboxOptions<Prepared extends PreparedPost> {
  graffiti: Graffiti;
  /** Assign the final URL and prepare the upload, without publishing anything. */
  preparePost: (
    object: GraffitiPostObject<{}>,
    session: GraffitiSession,
  ) => Promise<Prepared>;
  /** Publish the prepared data. Retrying it must preserve the object and URL. */
  postPrepared: (post: Prepared, session: GraffitiSession) => Promise<unknown>;
  /**
   * Delay before publication, in milliseconds. Defaults to 1000 (one second).
   * The running page's delay pauses while hidden and resumes with time remaining.
   */
  gracePeriod?: number;
  /** Reuse this name after refresh; use different names for different backends. */
  cacheName?: string;
}

type Cursor = {
  backend: string;
  cache: string;
  channels: string[];
  schema: JSONSchema;
  actor: string | null;
  // Absent for the initial snapshot; continuations always carry a sequence.
  sequence?: number;
  // Optimistic states (true means deleted) awaiting backend acknowledgement.
  pending: Record<string, boolean>;
};

/** Queues object writes in Cache Storage, leaving media to the implementation. */
export class GraffitiOutbox<
  Prepared extends PreparedPost,
> extends GraffitiRuntimeTypes {
  constructor(options: GraffitiOutboxOptions<Prepared>) {
    super(new Outbox(options));
  }
}

class Outbox<Prepared extends PreparedPost> implements Graffiti {
  private readonly store: OutboxStore<Prepared>;
  private readonly gracePeriod: number;
  private readonly sessions = new Map<string, GraffitiSession>();
  private readonly writes = new PublicationQueue(async (url, actor) => {
    // Resolve credentials when the write starts, not when it was scheduled.
    const session = this.sessions.get(actor);
    if (session)
      await this.store.lock(url, () => this.publish(url, session, true));
  });
  private readonly unloadWarning = new UnloadWarning(this.writes.now);
  readonly sessionEvents: Graffiti["sessionEvents"];
  login: Graffiti["login"];
  logout: Graffiti["logout"];
  actorToHandle: Graffiti["actorToHandle"];
  handleToActor: Graffiti["handleToActor"];
  postMedia: Graffiti["postMedia"];
  getMedia: Graffiti["getMedia"];
  deleteMedia: Graffiti["deleteMedia"];

  constructor(private readonly options: GraffitiOutboxOptions<Prepared>) {
    this.gracePeriod = options.gracePeriod ?? 1000;
    if (!Number.isFinite(this.gracePeriod) || this.gracePeriod < 0)
      throw new TypeError(
        "gracePeriod must be a nonnegative number of milliseconds",
      );
    this.store = new OutboxStore(options.cacheName ?? "graffiti-outbox-v1");
    const { graffiti } = options;
    this.sessionEvents = graffiti.sessionEvents;
    this.login = graffiti.login.bind(graffiti);
    this.logout = graffiti.logout.bind(graffiti);
    this.actorToHandle = graffiti.actorToHandle.bind(graffiti);
    this.handleToActor = graffiti.handleToActor.bind(graffiti);
    this.postMedia = graffiti.postMedia.bind(graffiti);
    this.getMedia = graffiti.getMedia.bind(graffiti);
    this.deleteMedia = graffiti.deleteMedia.bind(graffiti);
    this.sessionEvents.addEventListener("login", (event) => {
      const { session, error } = (event as GraffitiLoginEvent).detail;
      if (!error) void this.resume(session, true).catch(console.error);
    });
    this.sessionEvents.addEventListener("logout", (event) => {
      const { actor, error } = (event as GraffitiLogoutEvent).detail;
      if (!error) this.sessions.delete(actor);
    });
  }

  // Credentials stay with the running implementation, not in Cache Storage.
  private async resume(session: GraffitiSession, rescan = false) {
    const known = this.sessions.has(session.actor);
    this.sessions.set(session.actor, session);
    if (known && !rescan) return;
    try {
      for (const deadline of await this.store.deadlines()) {
        // A login rescan must not replace an already-paused local deadline
        // with the earlier wall-clock deadline saved for crash recovery.
        if (deadline.actor === session.actor && !this.writes.has(deadline.url))
          this.schedule(deadline, deadline.due, deadline.retryAt);
      }
    } catch (error) {
      this.sessions.delete(session.actor);
      throw error;
    }
  }

  private schedule({ url, actor }: Pick<GraffitiObjectBase, "url" | "actor">, due: number, retryAt = due) {
    this.unloadWarning.add(url, this.writes.deadline(due));
    this.writes.add(url, actor, retryAt);
  }

  post = async <Schema extends JSONSchema>(
    object: GraffitiPostObject<Schema>,
    session: GraffitiSession,
  ): Promise<GraffitiObject<Schema>> => {
    const snapshot = cloneGraffitiData(object);
    await this.resume(session);
    const prepared = await this.options.preparePost(snapshot, session);
    const { due } = await this.store.put({ data: omitUndefinedAllowed(prepared) }, this.gracePeriod);
    this.schedule(prepared.object, due);
    return structuredClone(prepared.object) as GraffitiObject<Schema>;
  };

  // Called with the URL lock held, so publication and cancellation cannot race.
  private async publish(
    url: string,
    session: GraffitiSession,
    background = false,
  ) {
    const pending = await this.store.get(url);
    if (pending && pending.data.object.actor !== session.actor)
      throw new GraffitiErrorForbidden();
    this.writes.remove(url);
    if (!pending) {
      this.unloadWarning.remove(url);
      if (!background) await this.options.graffiti.flush(url, session);
      return;
    }
    // Another tab may have postponed the retry while this job was waiting.
    if (background && (pending.retryAt ?? pending.due) > Date.now()) {
      this.schedule(pending.data.object, pending.due, pending.retryAt);
      return;
    }
    try {
      if (pending.tombstone) {
        await this.options.graffiti.delete(url, session).catch((error) => {
          // A refresh can replay a deletion that already reached storage.
          // The backend may bundle its own copy of the API's error classes.
          if (error?.name !== "GraffitiErrorNotFound") throw error;
        });
      } else await this.options.postPrepared(pending.data, session);
      await this.options.graffiti.flush(url, session);
      await this.store.remove(url);
      this.unloadWarning.remove(url);
    } catch (error) {
      if (background) {
        // Keep the background retry deadline across refreshes too.
        pending.retryAt = Date.now() + 5000;
        await this.store.update(pending).catch(console.error);
        this.schedule(pending.data.object, pending.due, pending.retryAt);
      } else {
        // An explicit failure ends this write, including its optimistic view.
        // Retrying requires a new post/delete, not another flush of this URL.
        await this.store.cancel(pending);
        this.unloadWarning.remove(url);
      }
      throw error;
    }
  }

  flush: Graffiti["flush"] = async (url, session) =>
    this.unloadWarning.during(async () => {
      await this.resume(session);
      // Explicit confirmation need not wait behind unrelated background work.
      await this.store.lock(url, () => this.publish(url, session));
    });

  delete: Graffiti["delete"] = async (urlObject, session) => {
    const url = unpackObjectUrl(urlObject);
    await this.resume(session);
    return this.store.lock(url, async () => {
      const pending = await this.store.get(url);
      const object = pending
        ? pending.data.object
        : await this.options.graffiti.get(url, {}, session);
      if (object.actor !== session.actor) throw new GraffitiErrorForbidden();
      if (pending?.tombstone) throw new GraffitiErrorNotFound();
      if (pending) {
        // Cancel a post that never reached storage without sending a delete.
        await this.store.cancel(pending);
        this.writes.remove(url);
        this.unloadWarning.remove(url);
      } else {
        const { due } = await this.store.put(
          { data: omitUndefinedAllowed({ object }), tombstone: true },
          this.gracePeriod,
        );
        this.schedule(object, due);
      }
      return object;
    });
  };

  get = async <Schema extends JSONSchema>(
    ...args: Parameters<typeof Graffiti.prototype.get<Schema>>
  ): Promise<GraffitiObject<Schema>> => {
    const [url, schema, options] = args;
    const { session, maxSize } = normalizeGraffitiReadOptions(options);
    if (session) await this.resume(session);
    const pending = await this.store.get(unpackObjectUrl(url));
    if (!pending)
      return this.options.graffiti.get<Schema>(url, schema, options);
    if (
      pending.tombstone ||
      !isActorAllowedGraffitiObject(pending.data.object, session)
    )
      throw new GraffitiErrorNotFound("Object not found");
    const object = maskGraffitiObject(pending.data.object, [], session?.actor);
    const validate = await compileGraffitiObjectSchema(schema);
    if (!validate(object)) throw new GraffitiErrorSchemaMismatch();
    return limitObjectSize(object, maxSize);
  };

  sizeOf: Graffiti["sizeOf"] = (...args) => this.options.graffiti.sizeOf(...args);

  discover = <Schema extends JSONSchema>(
    ...args: Parameters<typeof Graffiti.prototype.discover<Schema>>
  ) => {
    const [channels, schema, options] = args;
    const readOptions = normalizeGraffitiReadOptions(options);
    return this.read(
      this.options.graffiti.discover<Schema>(channels, schema, readOptions),
      {
        backend: "",
        cache: this.store.name,
        channels,
        schema,
        actor: readOptions.session?.actor ?? null,
        pending: {},
      },
      readOptions,
    );
  };

  async *continueDiscover<Schema extends JSONSchema>(
    ...args: Parameters<Graffiti["continueDiscover"]>
  ): GraffitiObjectStream<Schema> {
    const [cursor, options] = args;
    const readOptions = normalizeGraffitiReadOptions(options);
    let query: Cursor;
    try {
      query = JSON.parse(cursor);
      if (
        query.cache !== this.store.name ||
        typeof query.backend !== "string" ||
        !Array.isArray(query.channels) ||
        typeof query.sequence !== "number" ||
        !Number.isSafeInteger(query.sequence) ||
        query.sequence < 0 ||
        !query.pending ||
        typeof query.pending !== "object" ||
        Array.isArray(query.pending) ||
        !Object.values(query.pending).every(
          (deleted) => typeof deleted === "boolean",
        ) ||
        !(
          typeof query.schema === "boolean" ||
          (query.schema && typeof query.schema === "object")
        )
      )
        throw new Error();
    } catch {
      throw new GraffitiErrorCursorExpired();
    }
    if (query.actor !== (readOptions.session?.actor ?? null))
      throw new GraffitiErrorForbidden();
    return yield* this.read(
      this.options.graffiti.continueDiscover<Schema>(query.backend, readOptions),
      query,
      readOptions,
    );
  }

  private async *read<Schema extends JSONSchema>(
    backend: GraffitiObjectStream<Schema>,
    query: Cursor,
    { session, maxSize }: GraffitiReadOptions,
  ): GraffitiObjectStream<Schema> {
    if (session) await this.resume(session);
    const validate = await compileGraffitiObjectSchema<Schema>(
      query.schema as Schema,
    );
    type State = "pending" | "deleting" | "published" | "deleted";
    const states = new Map<string, State>(
      Object.entries(query.pending).map(([url, deleted]) => [
        url,
        deleted ? "deleting" : "pending",
      ]),
    );
    const isDeleted = (state?: State) =>
      state === "deleting" || state === "deleted";
    const isPending = (state: State) =>
      state === "pending" || state === "deleting";
    function accept(url: string, state: State, fromBackend = false) {
      const previous = states.get(url);
      // A pending deletion hides the backend's still-live object. Local rollback
      // after a failed flush can restore it, however.
      if (fromBackend && state === "published" && isDeleted(previous))
        return false;
      // Do not replay an older optimistic entry after its acknowledgement.
      if (state === "pending" && previous) return false;
      if (state === "deleting" && previous === "deleted") return false;
      states.set(url, state);
      return !previous || isDeleted(previous) !== isDeleted(state);
    }
    const store = this.store;
    async function* localChanges(since?: number) {
      let local;
      try {
        local = await store.read(since);
      } catch (error) {
        // Only objects still awaiting a backend acknowledgement depend on the
        // local change log. Other readers can keep their persistent cursor.
        if (
          !(error instanceof GraffitiErrorCursorExpired) ||
          [...states.values()].some(isPending)
        )
          throw error;
        local = await store.read();
      }
      query.sequence = local.sequence;
      for (const entry of local.entries) {
        if (
          !entry.object.channels.some((channel) =>
            query.channels.includes(channel),
          ) ||
          !isActorAllowedGraffitiObject(entry.object, session)
        )
          continue;
        const object = maskGraffitiObject(
          entry.object,
          query.channels,
          session?.actor,
        );
        if (!validate(object)) continue;
        if (!(await fitsMaxSize(object, maxSize))) {
          states.delete(object.url);
          continue;
        }
        const deleted = entry.tombstone === true;
        const state = deleted
          ? (entry.pending ? "deleting" : "deleted")
          : (entry.pending ? "pending" : "published");
        const accepted = accept(object.url, state);
        // Initial discovery hides queued deletions without announcing tombstones.
        if (accepted && !(since === undefined && deleted))
          yield deleted ? { object, tombstone: true as const } : { object };
      }
    }
    try {
      yield* localChanges(query.sequence);
      let cursor: string;
      while (true) {
        const next = await backend.next();
        if (next.done) {
          cursor = next.value.cursor;
          break;
        }
        const entry = next.value;
        if (entry.error || accept(entry.object.url, entry.tombstone ? "deleted" : "published", true)) {
          yield entry;
        }
      }
      // Include changes accepted while the backend query was running, so its
      // results cannot race ahead of the cursor's local position.
      yield* localChanges(query.sequence);
      return {
        cursor: JSON.stringify({
          ...query,
          backend: cursor,
          pending: Object.fromEntries(
            [...states]
              .filter(([, state]) => isPending(state))
              .map(([url, state]) => [url, isDeleted(state)]),
          ),
        }),
      };
    } finally {
      await backend.return({ cursor: "" });
    }
  }
}
