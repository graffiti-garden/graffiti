import { compileGraffitiObjectSchema, normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import {
  type Graffiti, type GraffitiObject, type GraffitiObjectStreamError, type GraffitiReadOptions,
  type GraffitiSession, type JSONSchema,
} from "@graffiti-garden/api";
import { announcementSchema, streamId, type Announcement } from "./schema.js";
import { receiveStream, type ReceivedStream } from "./receive.js";
import { poll } from "./poll.js";
import { abortable, maxObjectSize } from "./common.js";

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
  const iterator = discover(graffiti, channels, schema, normalizeGraffitiReadOptions(options), controller.signal);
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
  graffiti: Graffiti, channels: string[], schema: Schema, options: GraffitiReadOptions, signal: AbortSignal,
): AsyncGenerator<StreamResult<Schema>, void> {
  const readOptions = { maxSize: maxObjectSize, ...options };
  const sources = new Map<string, { object: GraffitiObject<Schema>; latest: Announcement }>();
  try {
    const validate = await abortable(compileGraffitiObjectSchema(schema), signal);
    for await (const entry of poll(graffiti, channels, announcementSchema, readOptions, signal)) {
      signal.throwIfAborted();
      if (entry?.error) yield entry;
      else if (entry && !entry.tombstone && entry.object.value.liveStream.expires > Date.now() && validate(entry.object)) {
        // Deleting an announcement is routine; only its lease controls presence.
        const object = entry.object;
        const id = streamId(object);
        const previous = sources.get(id);
        if (previous) {
          if (object.value.liveStream.expires > previous.latest.value.liveStream.expires) previous.latest = object;
        } else {
          const source = { object: object as GraffitiObject<Schema>, latest: object };
          sources.set(id, source);
          yield { id, object: source.object, receive: () => receiveStream(graffiti, source.latest, readOptions) };
        }
      }
      // Apply a renewal before expiring its source, including after a busy frame.
      for (const [id, source] of sources) {
        if (source.latest.value.liveStream.expires > Date.now()) continue;
        sources.delete(id);
        yield { id, object: source.object, tombstone: true };
      }
    }
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
  }
}
