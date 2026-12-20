import {
  GraffitiErrorCursorExpired,
  GraffitiErrorInvalidSchema,
} from "@graffiti-garden/api";
import { ReadyQueue } from "../../../../0-shared/ready-queue.js";

interface SourceStream<T extends object> {
  origin: string;
  messages: AsyncGenerator<T | { error: Error }, void>;
}

/** Read all inboxes concurrently, identifying the source of each error. */
export async function* mergeInboxStreams<T extends object>(
  streams: SourceStream<T>[],
  onInboxError: (error: Error) => void,
) {
  // Keep one read in flight per inbox. A caller can pause at a yield or close
  // without consuming the prefetched result, so handle rejection immediately.
  async function next(stream: SourceStream<T>) {
    try {
      return { stream, result: await stream.messages.next() };
    } catch (cause) {
      return {
        stream,
        error: cause instanceof Error ? cause : new Error(String(cause)),
      };
    }
  }

  // Wait for each read once. Repeatedly racing a slow inbox against a
  // busy one would leave a listener on the slow read for every message.
  const completed = new ReadyQueue<Awaited<ReturnType<typeof next>>>();
  const pending = new Set<SourceStream<T>>();
  function start(stream: SourceStream<T>) {
    pending.add(stream);
    void next(stream).then((result) => completed.push(result));
  }

  for (const stream of streams) start(stream);
  try {
    while (pending.size) {
      const ready = await completed.shift();
      const { stream } = ready;
      const { origin } = stream;
      pending.delete(stream);
      if (ready.error !== undefined) {
        const { error } = ready;
        if (
          error instanceof GraffitiErrorCursorExpired ||
          error instanceof GraffitiErrorInvalidSchema
        )
          throw error;
        // Notify even if the caller stops iterating at this error.
        onInboxError(error);
        yield { error, origin };
      } else if (!ready.result.done) {
        // Only errors need the origin. Each inbox tracks its own pending reads.
        const item = ready.result.value;
        yield "error" in item ? { error: item.error, origin } : item;
        // Don't start another page while the caller decides whether to stop.
        start(stream);
      }
    }
  } finally {
    await Promise.all(
      streams.map((stream) => {
        const close = stream.messages.return();
        // Other inboxes may still be waiting on a service. Their outstanding
        // next() must settle before the generator can run its finally block.
        if (!pending.has(stream)) return close;
        return void close.catch(() => {});
      }),
    );
  }
}
