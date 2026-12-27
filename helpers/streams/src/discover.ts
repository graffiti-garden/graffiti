import type {
  Graffiti, GraffitiObject, GraffitiReadOptions, GraffitiSession, JSONSchema,
} from "@graffiti-garden/api";
import { normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import { Lifetime, lifetimeMs, ms } from "./common.js";
import { poll } from "./poll.js";
import { createPlayer } from "./receive.js";
import { frameSchema, streamId, type Frame, type FrameObject, type Header } from "./schema.js";

export type StreamResult<Schema extends JSONSchema = {}> =
  | { error: Error; id?: string; origin?: string }
  | ({ error?: undefined; id: string; object: GraffitiObject<Schema> } & (
      | { tombstone?: undefined; stream: MediaStream }
      | { tombstone: true }
    ));

type Source = {
  life: Lifetime;
  last: number;
  timestamp: number;
  writer?: WritableStreamDefaultWriter<Frame>;
};

/**
 * Play each matching publication and yield its stream, then a tombstone on expiry.
 * Breaking the loop or calling return() stops all players, even during a pending read.
 */
export function discoverStreams<const Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema,
  options?: GraffitiReadOptions | GraffitiSession | null,
): AsyncGenerator<StreamResult<Schema>, void> {
  const watch = new Lifetime();
  // Players keep running between next() calls. Queue only arrivals, departures and errors.
  const pending = new Map<string, StreamResult<Schema>>();
  let wake = Promise.withResolvers<void>();
  function emit(key: string, result: StreamResult<Schema>) {
    pending.set(key, result);
    wake.resolve();
  }

  async function readFrames() {
    const read = { ...normalizeGraffitiReadOptions(options) };
    read.maxSize ??= 3 * 1024 * 1024;
    const sources = new Map<string, Source>();
    const ended = new Map<string, number>();
    watch.cleanup(() => {
      for (const source of sources.values()) source.life.close();
      pending.clear();
    });
    watch.interval(() => {
      for (const [id, source] of sources) {
        if (performance.now() - source.last < lifetimeMs) continue;
        source.life.close();
        sources.delete(id);
        // Cursor restarts can replay objects from an already expired stream.
        ended.set(id, source.timestamp);
        if (ended.size > 1024) ended.delete(ended.keys().next().value!);
      }
    }, ms(250));

    function connect(id: string, object: FrameObject, header: Header) {
      const life = new Lifetime();
      const source: Source = { life, last: performance.now(), timestamp: object.value.moq.timestamp };
      sources.set(id, source);

      // Graffiti applies the application schema to every header.
      const matched = object as FrameObject & GraffitiObject<Schema>;
      function ready(stream: MediaStream) {
        emit(id, { id, object: matched, stream });
        life.cleanup(() => {
          // Discard a stream that expired before the caller saw it.
          if (!watch.abort.aborted && !pending.delete(id)) {
            emit(`end:${id}`, { id, object: matched, tombstone: true });
          }
        });
      }

      // Keep a failed source until expiry so later frames cannot restart it.
      life.cleanup(() => {
        void source.writer?.abort();
        source.writer = undefined;
        if (life.error == null || watch.abort.aborted) return;
        const error = life.error instanceof Error ? life.error : new Error(String(life.error));
        emit(`failure:${id}`, { id, error });
      });
      try {
        // Serialize Blob reads within one publication. A slow read must not
        // block unrelated players or leave an unbounded backlog.
        const feed = createPlayer(life, header, ready);
        source.writer = new WritableStream<Frame>({
          async write(frame) { if (await feed(frame)) source.last = performance.now(); },
        }, { highWaterMark: 64 }).getWriter();
      } catch (error) { life.fail(error); }
      return source;
    }

    for await (const entry of poll(graffiti, channels, frameSchema(schema), read, watch)) {
      if (watch.abort.aborted) return;
      if (entry.error) { emit(`origin:${entry.origin}`, entry); continue; }
      const frame = entry.object.value.moq;
      const id = streamId(entry.object.actor, frame.stream);
      let source = sources.get(id);
      if (!source) {
        if (!frame.header || frame.frame !== 0 || frame.timestamp <= (ended.get(id) ?? -1)) continue;
        ended.delete(id);
        source = connect(id, entry.object, frame.header);
      }
      const newer = frame.timestamp > source.timestamp;
      if (newer) source.timestamp = frame.timestamp;
      if (!source.writer) {
        if (newer) source.last = performance.now();
      } else if (source.writer.desiredSize) {
        void source.writer.write(frame).catch(source.life.fail);
      }
    }
  }

  async function* results() {
    const reading = readFrames().catch(watch.fail);
    try {
      while (!watch.abort.aborted) {
        await watch.wait(wake.promise);
        wake = Promise.withResolvers<void>();
        for (const [key, result] of pending) {
          if (watch.abort.aborted) return;
          pending.delete(key);
          yield result;
        }
      }
    } finally {
      watch.close();
      await reading;
      if (watch.error != null) throw watch.error;
    }
  }

  const iterator = results();
  // Native generators queue return() behind next(). Interrupt the wait first.
  const finish = iterator.return.bind(iterator);
  iterator.return = value => {
    watch.close();
    return finish(value);
  };
  return iterator;
}
