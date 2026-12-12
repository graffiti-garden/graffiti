import { compileGraffitiObjectSchema, normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import {
  type Graffiti, type GraffitiObject, type GraffitiObjectStreamError, type GraffitiReadOptions,
  type GraffitiSession, type JSONSchema,
} from "@graffiti-garden/api";
import { announcementSchema, streamId, type Announcement } from "./schema.js";
import { receiveStream, type ReceivedStream } from "./receive.js";
import { poll } from "./poll.js";
import { maxObjectSize } from "./common.js";

export type DiscoverStreamsOptions = GraffitiReadOptions & { signal?: AbortSignal };
export type StreamResult<Schema extends JSONSchema = {}> = GraffitiObjectStreamError | {
  error?: undefined;
  id: string;
  object: GraffitiObject<Schema>;
} & ({ tombstone: true } | {
  tombstone?: undefined;
  receive(options?: { signal?: AbortSignal }): Promise<ReceivedStream>;
});

/**
 * Continuously discover logical streams, filtering whole objects just like discover.
 * Renewals and object deletion are internal. A tombstone means a stream's lease expired,
 * not that its underlying objects were necessarily deleted from persistent storage.
 * Breaking iteration stops discovery; receivers already created are independent.
 */
export async function* discoverStreams<Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema,
  options?: DiscoverStreamsOptions | GraffitiSession | null,
): AsyncGenerator<StreamResult<Schema>, void> {
  const signal = options && "signal" in options && options.signal || new AbortController().signal;
  const readOptions = { maxSize: maxObjectSize, ...normalizeGraffitiReadOptions(options) };
  const validate = await compileGraffitiObjectSchema(schema);
  const sources = new Map<string, { object: GraffitiObject<Schema>; latest: Announcement }>();
  try {
    for await (const entry of poll(graffiti, channels, announcementSchema, readOptions, signal)) {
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
          yield { id, object: source.object, receive: receiveOptions => receiveStream(graffiti, source.latest, {
            ...readOptions, signal: receiveOptions?.signal,
          }) };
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
