import type {
  Graffiti,
  GraffitiSession,
  GraffitiReadOptions,
  JSONSchema,
  GraffitiObjectBase,
  GraffitiObjectStream,
  GraffitiObjectStreamEntry,
  GraffitiObjectUrl,
  GraffitiObjectStreamTombstone,
} from "@graffiti-garden/api";
import {
  normalizeGraffitiReadOptions,
  compileGraffitiObjectSchema,
  cloneGraffitiData,
  DEFAULT_DISCOVER_MAX_SIZE,
  fitsMaxSize,
  isActorAllowedGraffitiObject,
  maskGraffitiObject,
  unpackObjectUrl,
} from "@graffiti-garden/api/utilities";
import { Repeater } from "@repeaterjs/repeater";
export type * from "@graffiti-garden/api";

/**
 * A result from a Graffiti object stream without errors.
 */
export type GraffitiObjectStreamSuccess<Schema extends JSONSchema> =
  | GraffitiObjectStreamEntry<Schema>
  | GraffitiObjectStreamTombstone;

export type GraffitiSynchronizeCallback = (
  object: GraffitiObjectStreamSuccess<{}>,
) => void | Promise<void>;

export interface GraffitiSynchronizeOptions {
  /**
   * Allows synchronize to listen to all objects, not just those
   * that the session is allowed to see. This is useful to get a
   * global view of all Graffiti objects passsing through the system,
   * for example to build a client-side cache. Additional mechanisms
   * should be in place to ensure that users do not see objects or
   * properties they are not allowed to see.
   *
   * Default: `false`
   */
  omniscient?: boolean;
}

/**
 * Wraps the [Graffiti API](https://api.graffiti.garden/classes/Graffiti.html)
 * so that changes made or received in one part of an application
 * are automatically routed to other parts of the application.
 * This is an important tool for building responsive
 * and consistent user interfaces, and is built upon to make
 * the [Graffiti Vue Plugin](https://vue.graffiti.garden/variables/GraffitiPlugin.html)
 * and possibly other front-end libraries in the future.
 *
 * [See a live example](/example).
 *
 * Specifically, this library provides the following *synchronize*
 * methods to correspond with each of the following Graffiti API methods:
 *
 * | API Method | Synchronize Method |
 * |------------|--------------------|
 * | {@link get} | {@link synchronizeGet} |
 * | {@link discover} | {@link synchronizeDiscover} |
 *
 * Whenever a change is made via {@link post} and {@link delete} or
 * received from {@link get}, {@link discover}, and {@link continueDiscover},
 * those changes are forwarded to the appropriate synchronize method.
 * Failed `get` and `delete` calls do not emit synchronization events.
 * Each synchronize method returns an iterator that streams these changes
 * continually until the user calls `return` on the iterator or `break`s out of the loop,
 * allowing for live updates without additional polling.
 *
 * Example 1: Suppose a user publishes a post using {@link post}. If the feed
 * displaying that user's posts is using {@link synchronizeDiscover} to listen for changes,
 * then the user's new post will instantly appear in their feed, giving the UI a
 * responsive feel.
 *
 * Example 2: Suppose one of a user's friends changes their name. As soon as the
 * user's application receives one notice of that change (using {@link get}
 * or {@link discover}), then {@link synchronizeDiscover} listeners can be used to update
 * all instance's of that friend's name in the user's application instantly,
 * providing a consistent user experience.
 *
 * Additionally, the library supplies a {@link synchronizeAll} method that can be used
 * to stream all the Graffiti changes that an application is aware of, which can be used
 * for caching or history building.
 *
 * The source code for this library is [available on GitHub](https://github.com/graffiti-garden/graffiti/tree/main/wrappers/synchronize/).
 *
 * @groupDescription 0 - Synchronize Methods
 * This group contains methods that listen for changes made via
 * {@link post}, and {@link delete} or fetched from
 * {@link get}, {@link discover}, or {@link continueDiscover} and then
 * streams appropriate changes to provide a responsive and consistent user experience.
 */
export class GraffitiSynchronize implements Graffiti {
  protected readonly graffiti: Graffiti;
  protected readonly callbacks = new Set<GraffitiSynchronizeCallback>();
  protected readonly options: GraffitiSynchronizeOptions;

  login: Graffiti["login"];
  flush: Graffiti["flush"];
  logout: Graffiti["logout"];
  sessionEvents: Graffiti["sessionEvents"];
  postMedia: Graffiti["postMedia"];
  getMedia: Graffiti["getMedia"];
  deleteMedia: Graffiti["deleteMedia"];
  actorToHandle: Graffiti["actorToHandle"];
  handleToActor: Graffiti["handleToActor"];

  /**
   * Wraps a Graffiti API instance to provide the synchronize methods.
   * The GraffitiSyncrhonize class rather than the Graffiti class
   * must be used for all functions for the synchronize methods to work.
   */
  constructor(
    /**
     * The [Graffiti API](https://api.graffiti.garden/classes/Graffiti.html)
     * instance to wrap.
     */
    graffiti: Graffiti,
    options?: GraffitiSynchronizeOptions,
  ) {
    this.options = options ?? {};
    this.graffiti = graffiti;
    this.login = graffiti.login.bind(graffiti);
    this.flush = graffiti.flush.bind(graffiti);
    this.logout = graffiti.logout.bind(graffiti);
    this.sessionEvents = graffiti.sessionEvents;
    this.postMedia = graffiti.postMedia.bind(graffiti);
    this.getMedia = graffiti.getMedia.bind(graffiti);
    this.deleteMedia = graffiti.deleteMedia.bind(graffiti);
    this.actorToHandle = graffiti.actorToHandle.bind(graffiti);
    this.handleToActor = graffiti.handleToActor.bind(graffiti);
  }

  protected synchronize<Schema extends JSONSchema>(
    matchObject: (object: GraffitiObjectBase) => boolean,
    channels: string[],
    schema: Schema,
    session?: GraffitiSession | null,
    maxSize = Infinity,
  ): AsyncGenerator<GraffitiObjectStreamSuccess<Schema>> {
    const repeater = new Repeater<GraffitiObjectStreamSuccess<Schema>>(
      async (push, stop) => {
        type Update = GraffitiObjectStreamSuccess<{}>;
        type Match = GraffitiObjectStreamSuccess<Schema>;
        const pending: Update[] = [];
        function deliver(update: Match) {
          if (maxSize === Infinity) {
            push(update);
            return;
          }
          return fitsMaxSize(update.object, maxSize).then(fits => {
            if (fits) push(update);
          }).catch(stop);
        }
        let matches: ((update: Update) => update is Match) | undefined;
        const callback: GraffitiSynchronizeCallback = (objectUpdate) => {
          if (
            !matchObject(objectUpdate.object) ||
            (!this.options.omniscient &&
              !isActorAllowedGraffitiObject(objectUpdate.object, session))
          )
            return;

          const object = this.options.omniscient
            ? objectUpdate.object
            : maskGraffitiObject(objectUpdate.object, channels, session?.actor);
          const update: Update = objectUpdate.tombstone
            ? { tombstone: true, object }
            : { object };
          if (!matches) pending.push(cloneGraffitiData(update));
          else if (matches(update)) return deliver(cloneGraffitiData(update));
        };

        // Subscribe before awaiting compilation (which can load AJV). Fast
        // getters/discovery must not lose updates during that startup window.
        this.callbacks.add(callback);
        try {
          const validate = await Promise.race([
            compileGraffitiObjectSchema(schema),
            stop.then(() => undefined),
          ]);
          if (!validate) return;
          matches = (update): update is Match => validate(update.object);
          for (const update of pending) {
            if (matches(update)) deliver(update);
          }
          pending.length = 0;
          await stop;
        } finally {
          this.callbacks.delete(callback);
          pending.length = 0;
        }
      },
    );

    // Return the repeater directly so return() can cancel a pending next().
    // An async generator wrapper queues return() behind that next(), which
    // otherwise waits forever when no more objects arrive.
    // Repeater's asyncDispose return type differs from AsyncGenerator's, but
    // its next/return/throw behavior is compatible.
    return repeater as unknown as AsyncGenerator<GraffitiObjectStreamSuccess<Schema>>;
  }

  /**
   * This method has the same signature as {@link discover} but listens for
   * changes made via {@link post} and {@link delete} or
   * fetched from {@link get}, {@link discover}, and {@link continueDiscover}
   * and then streams appropriate changes to provide a responsive and
   * consistent user experience.
   *
   * Unlike {@link discover}, this method continuously listens for changes
   * and will not terminate unless the user calls the `return` method on the iterator
   * or `break`s out of the loop.
   *
   * @group 0 - Synchronize Methods
   */
  synchronizeDiscover<Schema extends JSONSchema>(
    channels: string[],
    schema: Schema,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ): AsyncGenerator<GraffitiObjectStreamSuccess<Schema>> {
    const { session, maxSize = DEFAULT_DISCOVER_MAX_SIZE } = normalizeGraffitiReadOptions(options);
    function matchObject(object: GraffitiObjectBase) {
      return object.channels.some((channel) => channels.includes(channel));
    }
    return this.synchronize<Schema>(matchObject, channels, schema, session, maxSize);
  }

  /**
   * This method has the same signature as {@link get} but
   * listens for changes made via {@link post}, and {@link delete} or
   * fetched from {@link get}, {@link discover}, and {@link continueDiscover} and then
   * streams appropriate changes to provide a responsive and consistent user experience.
   *
   * Unlike {@link get}, which returns a single result, this method continuously
   * listens for changes which are output as an asynchronous stream, similar
   * to {@link discover}.
   *
   * @group 0 - Synchronize Methods
   */
  synchronizeGet<Schema extends JSONSchema>(
    objectUrl: string | GraffitiObjectUrl,
    schema: Schema,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ): AsyncGenerator<GraffitiObjectStreamSuccess<Schema>> {
    const { session, maxSize = Infinity } = normalizeGraffitiReadOptions(options);
    const url = unpackObjectUrl(objectUrl);
    function matchObject(object: GraffitiObjectBase) {
      return object.url === url;
    }
    return this.synchronize<Schema>(matchObject, [], schema, session, maxSize);
  }

  /**
   * Streams changes made to *any* object in *any* channel
   * and made by *any* user. You may want to use it in conjuction with
   * {@link GraffitiSynchronizeOptions.omniscient} to get a global view
   * of all Graffiti objects passing through the system. This is useful
   * for building a client-side cache, for example.
   *
   * Be careful using this method. Without additional filters it can
   * expose the user to content out of context.
   *
   * @group 0 - Synchronize Methods
   */
  synchronizeAll<Schema extends JSONSchema>(
    schema: Schema,
    options?: GraffitiReadOptions | GraffitiSession | null,
  ): AsyncGenerator<GraffitiObjectStreamSuccess<Schema>> {
    const { session } = normalizeGraffitiReadOptions(options);
    return this.synchronize<Schema>(() => true, [], schema, session);
  }

  protected async synchronizeDispatch(
    objectUpdate: GraffitiObjectStreamSuccess<{}>,
    waitForListeners = false,
  ) {
    const deliveries: Promise<void>[] = [];
    for (const callback of this.callbacks) {
      try {
        const delivery = callback(objectUpdate);
        if (delivery) deliveries.push(delivery);
      } catch (error) {
        // A broken listener must not make an already completed Graffiti
        // operation appear to have failed or prevent other listeners updating.
        console.error("Graffiti synchronize listener failed", error);
      }
    }
    if (deliveries.length) await Promise.allSettled(deliveries);
    if (waitForListeners) {
      // Wait for the listeners to receive
      // their objects, before returning the operation
      // that triggered them.
      //
      // This is important for mutators (put, patch, delete)
      // to ensure the application state has been updated
      // everywhere before returning, giving consistent
      // feedback to the user that the operation has completed.
      //
      // The opposite is true for accessors (get, discover, recoverOrphans),
      // where it is a weird user experience to call `get`
      // in one place and have the application update
      // somewhere else first. It is also less efficient.
      //
      // The hack is simply to await one "macro task cycle".
      // We need to wait for this cycle rather than using
      // `await push` in the callback, because it turns out
      // that `await push` won't resolve until the following
      // .next() call of the iterator, so if only
      // one .next() is called, this dispatch will hang.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  get: Graffiti["get"] = async (...args) => {
    const object = await this.graffiti.get(...args);
    this.synchronizeDispatch({ object });
    return object;
  };

  // @ts-ignore
  post: Graffiti["post"] = async (...args) => {
    const object = await this.graffiti.post<{}>(...args);
    await this.synchronizeDispatch({ object }, true);
    return object;
  };

  delete: Graffiti["delete"] = async (...args) => {
    const oldObject = await this.graffiti.delete(...args);
    await this.synchronizeDispatch({ tombstone: true, object: oldObject }, true);
    return oldObject;
  };

  sizeOf: Graffiti["sizeOf"] = (...args) => this.graffiti.sizeOf(...args);

  protected objectStream<Schema extends JSONSchema>(
    iterator: GraffitiObjectStream<Schema>,
  ): GraffitiObjectStream<Schema> {
    const this_ = this;
    return (async function* () {
      try {
        while (true) {
          const result = await iterator.next();
          if (result.done) return result.value;
          if (!result.value.error) {
            const value = result.value as GraffitiObjectStreamSuccess<{}>;
            await this_.synchronizeDispatch(value);
          }
          yield result.value;
        }
      } finally {
        await iterator.return({ cursor: "" });
      }
    })();
  }

  discover: Graffiti["discover"] = (...args) => {
    const iterator = this.graffiti.discover(...args);
    return this.objectStream<(typeof args)[1]>(iterator);
  };

  // @ts-ignore
  continueDiscover: Graffiti["continueDiscover"] = (...args) => {
    const iterator = this.graffiti.continueDiscover<{}>(...args);
    return this.objectStream<{}>(iterator);
  };
}
