import type { Graffiti, GraffitiReadOptions } from "@graffiti-garden/api";
import { sleep } from "@moq/clock";
import { ms, type Lifetime } from "./common.js";
import type { frameSchema } from "./schema.js";

/** Keep one discovery cursor per query. A stalled read must never block return(). */
export async function* poll(
  graffiti: Graffiti, channels: string[], schema: ReturnType<typeof frameSchema>, options: GraffitiReadOptions, life: Lifetime,
) {
  let cursor: string | undefined;
  while (!life.abort.aborted) {
    const began = performance.now();
    const first = cursor === undefined;
    const page = cursor === undefined ? graffiti.discover(channels, schema, options)
      : graffiti.continueDiscover<typeof schema>(cursor, options);
    let finished = false;
    try {
      while (!life.abort.aborted) {
        const next = await life.wait(page.next());
        if (!next) return;
        if (next.done) {
          cursor = next.value.cursor;
          finished = true;
          break;
        }
        if (next.value.error || !next.value.tombstone) yield next.value;
      }
    } catch (error) {
      if (!(error instanceof Error && error.name === "GraffitiErrorCursorExpired")) throw error;
      cursor = undefined;
    } finally {
      if (!finished) void page.return({ cursor: "" }).catch(() => {});
    }
    // Start the first continuation immediately. Some implementations already
    // pace subsequent pages. Only wait for what remains of the poll interval.
    if (first && finished) continue;
    const remaining = 50 - (performance.now() - began);
    if (remaining > 0) await life.wait(sleep(ms(remaining)));
  }
}
