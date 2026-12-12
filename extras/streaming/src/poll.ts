import type { Graffiti, GraffitiObjectStream, GraffitiReadOptions, JSONSchema } from "@graffiti-garden/api";
import { abortable, pause } from "./common.js";

/** Continue discovery internally. Null ticks let callers expire leases even if storage stalls. */
export async function* poll<Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema, options: GraffitiReadOptions, signal: AbortSignal,
) {
  let cursor: string | undefined;
  let iterator: GraffitiObjectStream<Schema> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    while (true) {
      signal.throwIfAborted();
      iterator ??= cursor === undefined ? graffiti.discover(channels, schema, options)
        : graffiti.continueDiscover<Schema>(cursor, options);
      let next: { result: Awaited<ReturnType<GraffitiObjectStream<Schema>["next"]>> } | { error: unknown } | undefined;
      let wake = Promise.withResolvers<void>();
      // One completion handler per read, even if that read takes many timer ticks.
      void iterator.next().then(result => { next = { result }; wake.resolve(); },
        error => { next = { error }; wake.resolve(); });
      while (!next) {
        timer = setTimeout(() => wake.resolve(), 50);
        await abortable(wake.promise, signal);
        clearTimeout(timer);
        wake = Promise.withResolvers<void>();
        if (!next) yield null;
      }
      signal.throwIfAborted();
      if ("error" in next) {
        iterator = undefined;
        cursor = undefined;
        const error = next.error instanceof Error ? next.error : new Error(String(next.error));
        if (error.name !== "GraffitiErrorCursorExpired") {
          yield { error, origin: "graffiti:streaming" };
          await pause(250, signal);
        }
      } else if (next.result.done) {
        cursor = next.result.value.cursor;
        iterator = undefined;
        // Local can finish an empty page immediately; don't spin on empty discovery.
        await pause(50, signal);
        yield null;
      } else yield next.result.value;
    }
  } finally {
    clearTimeout(timer);
    // An underlying request is not abortable. Don't make stopping wait for it.
    void iterator?.return({ cursor: "" }).catch(() => {});
  }
}
