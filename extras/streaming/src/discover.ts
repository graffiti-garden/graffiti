import { compileGraffitiObjectSchema, normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import {
  type Graffiti, type GraffitiObject, type GraffitiObjectStreamError, type GraffitiReadOptions,
  type GraffitiSession, type JSONSchema,
} from "@graffiti-garden/api";
import { announcementSchema, streamId } from "./schema.js";
import { receiveStream, type ReceivedStream } from "./receive.js";
import { poll } from "./poll.js";
import { abortable, announceIntervalMs, maxObjectSize } from "./common.js";
import { Lease } from "./presence.js";

export type StreamResult<Schema extends JSONSchema = {}> = GraffitiObjectStreamError | {
  error?: undefined;
  id: string;
  object: GraffitiObject<Schema>;
} & ({ tombstone: true } | {
  tombstone?: undefined;
  receive(): ReceivedStream;
});

/**
 * Continuously discover logical streams, filtering whole objects just like discover.
 * Renewals and object deletion are internal. A tombstone means a stream's lease expired,
 * not that its underlying objects were necessarily deleted from persistent storage.
 * Break the loop or call return() to stop discovery, even during a pending read.
 * Receivers already created are independent.
 */
export function discoverStreams<Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema,
  options?: GraffitiReadOptions | GraffitiSession | null,
): AsyncGenerator<StreamResult<Schema>, void> {
  const controller = new AbortController();
  const iterator = discover(graffiti, channels, schema, normalizeGraffitiReadOptions(options), controller);
  // A native generator queues return() behind next(). Wake that read first,
  // even if nobody will ever post to this channel.
  const finish = iterator.return.bind(iterator);
  iterator.return = value => {
    controller.abort();
    return finish(value);
  };
  return iterator;
}

async function* discover<Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema, options: GraffitiReadOptions, controller: AbortController,
): AsyncGenerator<StreamResult<Schema>, void> {
  const { signal } = controller;
  const readOptions = { maxSize: maxObjectSize, ...options };
  const sources = new Map<string, { object: GraffitiObject<Schema>; lease: Lease; live: boolean }>();
  // Keep reading renewals while the caller awaits playback or handles another
  // source. Queue only state changes, never the stream of renewal objects.
  const pending = new Map<string, StreamResult<Schema>>();
  let wake = Promise.withResolvers<void>();
  function enqueue(key: string, result: StreamResult<Schema>) {
    pending.set(key, result);
    wake.resolve();
  }

  async function watch() {
    const validate = await abortable(compileGraffitiObjectSchema(schema), signal);
    for await (const entry of poll(graffiti, channels, announcementSchema, readOptions, signal)) {
      signal.throwIfAborted();
      if (entry?.error) enqueue(`error:${entry.origin}`, entry);
      else if (entry && !entry.tombstone && validate(entry.object)) {
        const object = entry.object;
        const id = streamId(object);
        const source = sources.get(id);
        if (!source) {
          sources.set(id, { object: object as GraffitiObject<Schema>, lease: new Lease(object), live: false });
        } else {
          const previous = source.lease;
          source.lease = previous.renew(object);
          // A single saved announcement or a burst of replayed history is
          // insufficient evidence of a live publisher. Wait for a fresh renewal.
          if (!source.live && source.lease.receivedAt - previous.receivedAt >= announceIntervalMs / 2) {
            source.live = true;
            enqueue(id, { id, object: source.object, receive: () => receiveStream(graffiti, source.lease, readOptions) });
          }
        }
      }
      for (const [id, source] of sources) {
        if (!source.lease.expired()) continue;
        sources.delete(id);
        // If the caller never saw this source, drop its queued arrival too.
        if (source.live && !pending.delete(id)) {
          enqueue(`end:${id}`, { id, object: source.object, tombstone: true });
        }
      }
    }
  }

  let finished = false;
  const watching = watch();
  const finish = () => { finished = true; wake.resolve(); };
  void watching.then(finish, finish);
  try {
    while (!finished && !signal.aborted) {
      await wake.promise;
      wake = Promise.withResolvers<void>();
      for (const [key, result] of pending) {
        if (signal.aborted) return;
        pending.delete(key);
        yield result;
      }
    }
  } finally {
    controller.abort();
    try { await watching; }
    catch (error) { if (error !== signal.reason) throw error; }
  }
}
