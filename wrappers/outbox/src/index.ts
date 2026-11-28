import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  compileGraffitiObjectSchema,
  isActorAllowedGraffitiObject,
  maskGraffitiObject,
  normalizeGraffitiReadOptions,
  unpackObjectUrl,
  type Graffiti,
  type GraffitiLoginEvent,
  type GraffitiLogoutEvent,
  type GraffitiObject,
  type GraffitiObjectBase,
  type GraffitiObjectStream,
  type GraffitiPostObject,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import pLimit from "p-limit";
import { OutboxStore } from "./store.js";
import { UnloadWarning } from "./unload-warning.js";

/** Serializable publication data, including the object's final identity. */
export interface PreparedPost {
  object: GraffitiObjectBase;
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
  /** Delay before publication, in milliseconds. Defaults to 1000 (one second). */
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
  // URLs already returned locally, until backend discovery acknowledges them.
  pending: string[];
};

/** Delays object publication in Cache Storage, leaving media to the implementation. */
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
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly uploads = pLimit(4);
  private readonly unloadWarning = new UnloadWarning();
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
      for (const { post, due } of await this.store.all()) {
        if (post.object.actor === session.actor)
          this.schedule(post.object, due);
      }
    } catch (error) {
      this.sessions.delete(session.actor);
      throw error;
    }
  }

  private schedule({ url, actor }: GraffitiObjectBase, due: number | null) {
    this.unloadWarning.add(url);
    if (due === null || this.timers.has(url)) return;
    this.timers.set(
      url,
      setTimeout(
        () => {
          this.timers.delete(url);
          void this.uploads(async () => {
            // Check at execution time: this job may have waited behind other
            // uploads while the actor logged out or signed in again.
            const session = this.sessions.get(actor);
            if (session)
              await this.store.lock(url, () =>
                this.publish(url, session, true),
              );
          }).catch((error) => {
            console.error("Graffiti background publication failed", error);
          });
        },
        Math.max(0, due - Date.now()),
      ),
    );
  }

  post = async <Schema extends JSONSchema>(
    object: GraffitiPostObject<Schema>,
    session: GraffitiSession,
  ): Promise<GraffitiObject<Schema>> =>
    this.unloadWarning.during(async () => {
      await this.resume(session);
      const prepared = await this.options.preparePost(
        structuredClone(object),
        session,
      );
      const { due } = await this.store.put(prepared, this.gracePeriod);
      this.schedule(prepared.object, due);
      return structuredClone(prepared.object) as GraffitiObject<Schema>;
    });

  // Called with the URL lock held. Persist 'started' before any network work:
  // after a failed upload or a refresh, cancellation must still finish that work.
  private async publish(
    url: string,
    session: GraffitiSession,
    background = false,
  ) {
    const pending = await this.store.get(url);
    if (pending && pending.post.object.actor !== session.actor)
      throw new GraffitiErrorForbidden();
    clearTimeout(this.timers.get(url));
    this.timers.delete(url);
    if (!pending) {
      this.unloadWarning.remove(url);
      if (!background) await this.options.graffiti.flush(url, session);
      return;
    }
    // Another tab may have stopped retries or moved the deadline while this
    // job was waiting. Check the cached decision with the URL lock held.
    if (background && (pending.due === null || pending.due > Date.now())) {
      this.schedule(pending.post.object, pending.due);
      return;
    }
    // An explicit attempt takes over retrying. Save that before publication
    // so neither a failure nor a refresh silently restarts background work.
    if (!background) pending.due = null;
    try {
      pending.started = true;
      await this.store.update(pending);
      await this.options.postPrepared(pending.post, session);
      await this.options.graffiti.flush(url, session);
      await this.store.remove(url);
      this.unloadWarning.remove(url);
    } catch (error) {
      if (pending.due !== null) {
        // Keep the background retry deadline across refreshes too.
        pending.due = Date.now() + 5000;
        await this.store.update(pending).catch(console.error);
        this.schedule(pending.post.object, pending.due);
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

  delete: Graffiti["delete"] = async (urlObject, session) =>
    this.unloadWarning.during(async () => {
      const url = unpackObjectUrl(urlObject);
      await this.resume(session);
      return this.store.lock(url, async () => {
        const pending = await this.store.get(url);
        if (pending) {
          if (pending.post.object.actor !== session.actor)
            throw new GraffitiErrorForbidden();
          if (!pending.started) {
            await this.store.cancel(pending.post.object);
            clearTimeout(this.timers.get(url));
            this.timers.delete(url);
            this.unloadWarning.remove(url);
            return pending.post.object;
          }
          // An upload may already have reached storage. Finish it before deleting.
          await this.publish(url, session);
        }
        // Published objects are deleted directly by the implementation.
        return this.options.graffiti.delete(url, session);
      });
    });

  get = async <Schema extends JSONSchema>(
    ...args: Parameters<typeof Graffiti.prototype.get<Schema>>
  ): Promise<GraffitiObject<Schema>> => {
    const [url, schema, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    if (session) await this.resume(session);
    const pending = await this.store.get(unpackObjectUrl(url));
    if (!pending)
      return this.options.graffiti.get<Schema>(url, schema, options);
    if (!isActorAllowedGraffitiObject(pending.post.object, session))
      throw new GraffitiErrorNotFound();
    const object = maskGraffitiObject(pending.post.object, [], session?.actor);
    const validate = await compileGraffitiObjectSchema(schema);
    if (!validate(object)) throw new GraffitiErrorSchemaMismatch();
    return object;
  };

  discover = <Schema extends JSONSchema>(
    ...args: Parameters<typeof Graffiti.prototype.discover<Schema>>
  ) => {
    const [channels, schema, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    return this.read(
      this.options.graffiti.discover<Schema>(...args),
      {
        backend: "",
        cache: this.store.name,
        channels,
        schema,
        actor: session?.actor ?? null,
        pending: [],
      },
      session,
    );
  };

  async *continueDiscover<Schema extends JSONSchema>(
    ...args: Parameters<Graffiti["continueDiscover"]>
  ): GraffitiObjectStream<Schema> {
    const [cursor, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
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
        !Array.isArray(query.pending) ||
        !query.pending.every((url) => typeof url === "string") ||
        !(
          typeof query.schema === "boolean" ||
          (query.schema && typeof query.schema === "object")
        )
      )
        throw new Error();
    } catch {
      throw new GraffitiErrorCursorExpired();
    }
    if (query.actor !== (session?.actor ?? null))
      throw new GraffitiErrorForbidden();
    return yield* this.read(
      this.options.graffiti.continueDiscover<Schema>(query.backend, options),
      query,
      session,
    );
  }

  private async *read<Schema extends JSONSchema>(
    backend: GraffitiObjectStream<Schema>,
    query: Cursor,
    session: GraffitiSession | null | undefined,
  ): GraffitiObjectStream<Schema> {
    if (session) await this.resume(session);
    const validate = await compileGraffitiObjectSchema<Schema>(
      query.schema as Schema,
    );
    const pending = new Set(query.pending);
    const seen = new Set<string>();
    const store = this.store;
    async function* localChanges(since?: number) {
      let local;
      try {
        local = await store.read(since);
      } catch (error) {
        // Only objects still awaiting a backend acknowledgement depend on the
        // local change log. Other readers can keep their persistent cursor.
        if (!(error instanceof GraffitiErrorCursorExpired) || pending.size)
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
        const deleted = "tombstone" in entry;
        const key = `${deleted ? "delete" : "post"}:${object.url}`;
        if (seen.has(key) || (!deleted && seen.has(`delete:${object.url}`)))
          continue;
        seen.add(key);
        if (deleted) pending.delete(object.url);
        else {
          if (pending.has(object.url)) continue;
          pending.add(object.url);
        }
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
        if (entry.error) {
          yield entry;
          continue;
        }
        // Publishing a queued object is an acknowledgement, not a second post.
        const acknowledged = pending.delete(entry.object.url);
        const key = `${entry.tombstone ? "delete" : "post"}:${entry.object.url}`;
        const duplicate =
          seen.has(key) ||
          (!entry.tombstone &&
            (acknowledged || seen.has(`delete:${entry.object.url}`)));
        seen.add(key);
        if (!duplicate) yield entry;
      }
      // Include changes accepted while the backend query was running, so its
      // results cannot race ahead of the cursor's local position.
      yield* localChanges(query.sequence);
      return {
        cursor: JSON.stringify({
          ...query,
          backend: cursor,
          pending: [...pending],
        }),
      };
    } finally {
      await backend.return({ cursor: "" });
    }
  }
}
