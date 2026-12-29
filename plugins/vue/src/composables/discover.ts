import type { GraffitiVueDiscoverOptions } from "./read-options";
import type {
  GraffitiObject,
  GraffitiObjectStream,
  GraffitiObjectStreamError,
  GraffitiObjectStreamReturn,
  GraffitiSession,
  JSONSchema,
} from "@graffiti-garden/api";
import type { GraffitiObjectStreamSuccess } from "@graffiti-garden/wrapper-synchronize";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import type { MaybeRefOrGetter, Ref } from "vue";
import { ref, toValue, watch, onScopeDispose } from "vue";
import { useGraffitiSynchronize } from "../globals";

const BATCH_PERIOD_MS = 50;

/**
 * The [Graffiti.discover](https://api.graffiti.garden/classes/Graffiti.html#discover)
 * method as a reactive [composable](https://vuejs.org/guide/reusability/composables.html)
 * for use in the Vue [composition API](https://vuejs.org/guide/introduction.html#composition-api).
 *
 * Its corresponding renderless component is {@link GraffitiDiscover}.
 *
 * The arguments of this composable are largely the same as Graffiti.discover,
 * with the first two arguments and each option, including the optional session,
 * also accepting [Refs](https://vuejs.org/api/reactivity-core.html#ref)
 * or [getters](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Functions/get#description).
 * Set `options.autopoll` to `true` to automatically poll for new objects.
 * As the arguments change, the output will automatically update.
 * Reactivity only triggers when the root array or object changes,
 * not when the elements or properties change.
 * If you need deep reactivity, wrap your argument in a getter.
 *
 * @returns
 * - `objects`: A [ref](https://vuejs.org/api/reactivity-core.html#ref) that contains
 * an array of Graffiti objects.
 * - `poll`: A function that can be called to manually check for objects.
 * If a poll is already running, it waits for that poll.
 * - `error`: A ref containing a failure of the entire discovery, or `null`.
 * On failure, retries are automatic (e.g. to reconnect to the network).
 * - `isFirstPoll`: A boolean [ref](https://vuejs.org/api/reactivity-core.html#ref)
 * that is `true` until the first successful discovery completes.
 */
export function useGraffitiDiscover<Schema extends JSONSchema>(
  channels: MaybeRefOrGetter<string[]>,
  schema: MaybeRefOrGetter<Schema>,
  options?:
    | GraffitiVueDiscoverOptions
    | MaybeRefOrGetter<GraffitiSession | null | undefined>,
  /**
   * @deprecated Pass `{ session, autopoll }` as the third argument instead.
   */
  legacyAutopoll: MaybeRefOrGetter<boolean> = false,
) {
  const graffiti = useGraffitiSynchronize();
  const options_ = (): GraffitiVueDiscoverOptions =>
    normalizeGraffitiReadOptions(toValue(options));

  const autopoll_ = () => toValue(options_().autopoll) ?? toValue(legacyAutopoll);

  // Output
  const objectsRaw: Map<string, GraffitiObject<Schema>> = new Map();
  const objects: Ref<GraffitiObject<Schema>[]> = ref([]);
  const error = ref<Error | null>(null);
  let poll_ = async () => {};
  const poll = async () => poll_();
  const isFirstPoll = ref(true);

  // Maintain iterators for disposal
  let syncIterator: AsyncGenerator<GraffitiObjectStreamSuccess<Schema>>;
  let discoverIterator: GraffitiObjectStream<Schema>;
  // Close both streams independently so an idle sync listener cannot delay
  // disposal of an in-flight discovery stream.
  onScopeDispose(() => {
    void discoverIterator?.return({ cursor: "" }).catch(console.error);
    void syncIterator?.return(null).catch(console.error);
  });

  const refresh = ref(0);
  const args_ = () =>
    [
      toValue(channels),
      toValue(schema),
      { session: toValue(options_().session), refresh: toValue(options_().refresh), maxSize: toValue(options_().maxSize) },
    ] as const;
  watch(
    () => `${refresh.value}:${JSON.stringify(args_())}`,
    (_, __, onInvalidate) => {
      const args = args_();

      // Reset the output
      objectsRaw.clear();
      objects.value = [];
      error.value = null;
      isFirstPoll.value = true;

      // Initialize new iterators
      const mySyncIterator = graffiti.synchronizeDiscover<Schema>(...args);
      syncIterator = mySyncIterator;
      let myDiscoverIterator: GraffitiObjectStream<Schema>;

      // Set up automatic iterator cleanup
      let active = true;
      let flushBatch: (() => void) | undefined;
      let restartTimer: ReturnType<typeof setTimeout> | undefined;
      onInvalidate(() => {
        active = false;
        flushBatch?.();
        if (restartTimer !== undefined) clearTimeout(restartTimer);
        void myDiscoverIterator?.return({ cursor: "" }).catch(console.error);
        void mySyncIterator.return(null).catch(console.error);
      });
      function restartWatch(timeout = 0) {
        if (restartTimer !== undefined) clearTimeout(restartTimer);
        restartTimer = setTimeout(() => {
          restartTimer = undefined;
          if (!active) return;
          refresh.value++;
        }, timeout);
      }

      // Start to synchronize in the background
      // (all polling results will go through here)
      let syncFailure: Error | null = null;
      let then = 0;
      (async () => {
        try {
          for await (const result of mySyncIterator) {
            if (!active) break;
            if (result.tombstone) {
              objectsRaw.delete(result.object.url);
            } else {
              objectsRaw.set(result.object.url, result.object);
            }

            const now = Date.now();
            if (!flushBatch) {
              // If many objects are being received back to back,
              // flatten them in batches to prevent
              // excessive re-rendering
              const timeoutLength =
                now - then < BATCH_PERIOD_MS ? BATCH_PERIOD_MS : 0;
              flushBatch = () => {
                clearTimeout(timer);
                flushBatch = undefined;
                if (active) objects.value = Array.from(objectsRaw.values());
              };
              const timer = setTimeout(flushBatch, timeoutLength);
            }
            then = now;
          }
        } catch (e) {
          if (!active) return;
          syncFailure = e instanceof Error ? e : new Error(String(e));
          error.value = syncFailure;
          restartWatch(5000);
        }
      })();

      // Then set up a polling function
      let pollPromise: Promise<void> | undefined;
      let continueFn: () => GraffitiObjectStream<Schema> = () =>
        graffiti.discover<Schema>(...args);
      poll_ = () => {
        if (!active) return Promise.resolve();
        if (pollPromise) return pollPromise;

        if (!syncFailure) error.value = null;
        pollPromise = (async () => {
          let completed = false;
          let retryDelay: number | undefined;
          try {
            try {
              myDiscoverIterator = continueFn();
              discoverIterator = myDiscoverIterator;
            } catch (e) {
              error.value = e instanceof Error ? e : new Error(String(e));
              retryDelay = 5000;
              return;
            }

            while (active) {
              let result: IteratorResult<
                GraffitiObjectStreamSuccess<Schema> | GraffitiObjectStreamError,
                GraffitiObjectStreamReturn
              >;
              try {
                result = await myDiscoverIterator.next();
              } catch (e) {
                if (!active) return;
                if (
                  e instanceof GraffitiErrorCursorExpired ||
                  (e instanceof Error && e.name === "GraffitiErrorCursorExpired")
                ) {
                  // The cursor has expired; start discovery from scratch.
                  retryDelay = 0;
                } else {
                  error.value = e instanceof Error ? e : new Error(String(e));
                  retryDelay = 5000;
                }
                break;
              }
              if (!active) return;
              if (result.done) {
                continueFn = () =>
                  graffiti.continueDiscover<Schema>(result.value.cursor, { ...args[2], refresh: true });
                completed = true;
                break;
              } else if (result.value.error) {
                // An origin can fail without stopping the rest of discovery.
                console.error(result.value.error);
              }
            }
          } finally {
            // Let synchronized results reach Vue before the poll settles.
            await new Promise((resolve) => setTimeout(resolve, 0));
            // The poll is done, so we can flush early without waiting
            // for the render batch window. This prevents an unnecessary
            // wait if all the listener wants is for the poll to finish.
            flushBatch?.();
            // A watcher can start the next poll as soon as isFirstPoll changes.
            pollPromise = undefined;
            if (active) {
              if (completed && !syncFailure) {
                if (restartTimer !== undefined) clearTimeout(restartTimer);
                restartTimer = undefined;
                isFirstPoll.value = false;
                if (autopoll_()) void poll_();
              }
              if (retryDelay !== undefined) restartWatch(retryDelay);
            }
          }
        })();
        return pollPromise;
      };
      void poll();
    },
    { immediate: true },
  );

  // Start polling if autopoll turns true
  watch(
    autopoll_,
    (value) => value && poll(),
  );

  return {
    objects,
    error,
    poll,
    isFirstPoll,
  };
}
