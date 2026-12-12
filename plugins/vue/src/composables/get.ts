import type { GraffitiVueReadOptions } from "./read-options";
import type {
  GraffitiObject,
  GraffitiObjectUrl,
  GraffitiSession,
  JSONSchema,
} from "@graffiti-garden/api";
import type { GraffitiObjectStreamSuccess } from "@graffiti-garden/wrapper-synchronize";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { normalizeGraffitiReadOptions, unpackObjectUrl } from "@graffiti-garden/api/utilities";
import type { MaybeRefOrGetter, Ref } from "vue";
import { ref, toValue, watch, onScopeDispose } from "vue";
import { useGraffitiSynchronize } from "../globals";

/**
 * The [Graffiti.get](https://api.graffiti.garden/classes/Graffiti.html#get)
 * method as a reactive [composable](https://vuejs.org/guide/reusability/composables.html)
 * for use in the Vue [composition API](https://vuejs.org/guide/introduction.html#composition-api).
 *
 * Its corresponding renderless component is {@link GraffitiGet}.
 *
 * The arguments of this composable are the same as Graffiti.get,
 * with the first two arguments and each option, including the optional session,
 * also accepting [Refs](https://vuejs.org/api/reactivity-core.html#ref)
 * or [getters](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Functions/get#description).
 * As they change the output will automatically update.
 * Reactivity only triggers when the root array or object changes,
 * not when the elements or properties change.
 * If you need deep reactivity, wrap your argument in a getter.
 *
 * @returns
 * - `object`: A [ref](https://vuejs.org/api/reactivity-core.html#ref) containing
 * the retrieved object, `undefined` while loading, or `null` if not found or the fetch fails.
 * - `error`: A ref containing the fetch error for failures other than not found,
 * or `null` otherwise.
 * - `poll`: A function that can be called to manually check if the object has changed.
 * Polling asks the implementation to revalidate cached data.
 * If a poll is already running, it waits for that poll.
 */
export function useGraffitiGet<Schema extends JSONSchema>(
  url: MaybeRefOrGetter<GraffitiObjectUrl | string>,
  schema: MaybeRefOrGetter<Schema>,
  options?:
    | GraffitiVueReadOptions
    | MaybeRefOrGetter<GraffitiSession | null | undefined>,
): {
  object: Ref<GraffitiObject<Schema> | null | undefined>;
  error: Ref<Error | null>;
  poll: () => Promise<void>;
} {
  const graffiti = useGraffitiSynchronize();
  const options_ = (): GraffitiVueReadOptions =>
    normalizeGraffitiReadOptions(toValue(options));

  const object: Ref<GraffitiObject<Schema> | null | undefined> = ref(undefined);
  const error = ref<Error | null>(null);
  let poll_ = async () => {};
  const poll = async () => poll_();

  let iterator: AsyncGenerator<GraffitiObjectStreamSuccess<Schema>>;
  onScopeDispose(() => {
    iterator?.return(null);
  });

  const args_ = () =>
    [
      unpackObjectUrl(toValue(url)),
      toValue(schema),
      { session: toValue(options_().session), refresh: toValue(options_().refresh), maxSize: toValue(options_().maxSize) },
    ] as const;
  watch(
    () => JSON.stringify(args_()),
    (_, __, onInvalidate) => {
      const args = args_();

      // Reset the object value (undefined = "loading")
      object.value = undefined;
      error.value = null;

      // Initialize a new iterator
      const myIterator = graffiti.synchronizeGet<Schema>(...args);
      iterator = myIterator;

      // Make sure to dispose of the iterator when invalidated
      let active = true;
      onInvalidate(() => {
        active = false;
        myIterator.return(null);
      });

      // Listen to the iterator in the background,
      // it will receive results from polling below
      (async () => {
        try {
          for await (const result of myIterator) {
            if (!active) return;
            error.value = null;
            if (result.tombstone) {
              object.value = null;
            } else {
              object.value = result.object;
            }
          }
        } catch (e) {
          if (!active) return;
          object.value = null;
          error.value = e instanceof Error ? e : new Error(String(e));
        }
      })();

      // Then set up a polling function
      let initial = true;
      let pollPromise: Promise<void> | undefined;
      poll_ = () => {
        if (!active) return Promise.resolve();
        if (pollPromise) return pollPromise;
        pollPromise = (async () => {
          if (error.value) object.value = undefined;
          error.value = null;
          try {
            const options = { ...args[2], refresh: initial ? args[2].refresh : true };
            initial = false;
            await graffiti.get<Schema>(args[0], args[1], options);
          } catch (e) {
            if (!active) return;
            if (
              !(
                e instanceof GraffitiErrorNotFound ||
                (e instanceof Error && e.name === "GraffitiErrorNotFound")
              )
            ) {
              error.value = e instanceof Error ? e : new Error(String(e));
            }
            object.value = null;
          }

          // Wait for sync to receive the update
          await new Promise((resolve) => setTimeout(resolve, 0));
        })().finally(() => {
          pollPromise = undefined;
        });
        return pollPromise;
      };
      void poll();
    },
    { immediate: true },
  );

  return {
    object,
    error,
    poll,
  };
}
