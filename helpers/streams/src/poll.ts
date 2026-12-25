import type { Graffiti, GraffitiObjectStream, GraffitiReadOptions, JSONSchema } from "@graffiti-garden/api";
import type { Effect } from "@moq/signals";
import { pause } from "./common.js";

/** Continue discovery internally. Null ticks let callers expire leases even if storage stalls. */
export async function* poll<Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema, options: GraffitiReadOptions, lifetime: Effect,
) {
  let cursor: string | undefined;
  let iterator: GraffitiObjectStream<Schema> | undefined;
  let tick = Promise.withResolvers<void>();
  lifetime.interval(() => {
    tick.resolve();
    tick = Promise.withResolvers<void>();
  }, 50);
  // A Graffiti read can outlive its caller. Close it without waiting for it.
  lifetime.cleanup(() => { void iterator?.return({ cursor: "" }).catch(() => {}); });

  while (!lifetime.abort.aborted) {
    iterator ??= cursor === undefined ? graffiti.discover(channels, schema, options)
      : graffiti.continueDiscover<Schema>(cursor, options);
    const read = iterator.next().catch((error: unknown) => ({ error }));
    // Reuse a stalled read across ticks. Effect.race detaches the losing listener.
    let next;
    do {
      next = await lifetime.race(read, tick.promise);
      if (lifetime.abort.aborted) return;
      if (!next) yield null;
    } while (!next);
    if ("error" in next) {
      iterator = undefined;
      cursor = undefined;
      const error = next.error instanceof Error ? next.error : new Error(String(next.error));
      if (error.name !== "GraffitiErrorCursorExpired") {
        yield { error, origin: "graffiti:streaming" };
        await pause(250, lifetime);
      }
    } else if (next.done) {
      cursor = next.value.cursor;
      iterator = undefined;
      // Pace even implementations that return an empty page immediately.
      await lifetime.race(tick.promise);
      yield null;
    } else yield next.value;
  }
}
