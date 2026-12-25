import { compileGraffitiObjectSchema, normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import {
  type Graffiti, type GraffitiObject, type GraffitiObjectStreamError, type GraffitiReadOptions,
  type GraffitiSession, type JSONSchema,
} from "@graffiti-garden/api";
import { Effect } from "@moq/signals";
import { announcementSchema, streamId } from "./schema.js";
import { receiveStream, type ReceivedStream } from "./receive.js";
import { poll } from "./poll.js";
import { maxObjectSize } from "./common.js";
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
 * Report a source on its first matching announcement so playback can start immediately.
 * A saved announcement can briefly appear live. A tombstone reports expiry
 * after 1.5 seconds without a first renewal, or three seconds after the last one.
 * Break the loop or call return() to stop discovery, even during a pending read.
 * Receivers already created are independent.
 */
export function discoverStreams<Schema extends JSONSchema>(
  graffiti: Graffiti, channels: string[], schema: Schema,
  options?: GraffitiReadOptions | GraffitiSession | null,
): AsyncGenerator<StreamResult<Schema>, void> {
  const lifetime = new Effect();
  const readOptions = { maxSize: maxObjectSize, ...normalizeGraffitiReadOptions(options) };
  // Keep reading renewals while the caller awaits playback or handles another
  // source. Queue only state changes, never the stream of renewal objects.
  const pending = new Map<string, StreamResult<Schema>>();
  let wake = Promise.withResolvers<void>();

  async function watch() {
    const sources = new Map<string, { object: GraffitiObject<Schema>; lease: Lease }>();
    // A cursor restart can replay saved announcements even after a tombstone.
    const ended = new Map<string, number>();
    const validate = await lifetime.race(compileGraffitiObjectSchema(schema));
    if (!validate) return;
    for await (const entry of poll(graffiti, channels, announcementSchema, readOptions, lifetime)) {
      if (entry?.error) pending.set(`error:${entry.origin}`, entry);
      else if (entry && !entry.tombstone && validate(entry.object)) {
        const object = entry.object;
        const id = streamId(object);
        const source = sources.get(id);
        if (source) {
          source.lease = source.lease.renew(object);
        } else if (object.value.liveStream.expires > (ended.get(id) ?? -Infinity)) {
          ended.delete(id);
          const current = { object, lease: new Lease(object) };
          sources.set(id, current);
          pending.set(id, { id, object, receive: () => receiveStream(graffiti, current.lease, readOptions) });
        }
      }
      for (const [id, source] of sources) {
        if (!source.lease.expired()) continue;
        sources.delete(id);
        ended.set(id, source.lease.announcement.value.liveStream.expires);
        if (ended.size > 1024) ended.delete(ended.keys().next().value!);
        // If the caller never saw this source, drop its queued arrival too.
        if (!pending.delete(id)) {
          pending.set(`end:${id}`, { id, object: source.object, tombstone: true });
        }
      }
      if (pending.size) wake.resolve();
    }
  }

  async function* results() {
    const watching = watch();
    try {
      while (!lifetime.abort.aborted) {
        await lifetime.race(watching, wake.promise);
        wake = Promise.withResolvers<void>();
        for (const [key, result] of pending) {
          if (lifetime.abort.aborted) return;
          pending.delete(key);
          yield result;
        }
      }
    } finally {
      lifetime.close();
      await watching;
    }
  }

  const iterator = results();
  // A native generator queues return() behind next(). Wake that read first,
  // even if nobody will ever post to this channel.
  const finish = iterator.return.bind(iterator);
  iterator.return = value => {
    lifetime.close();
    return finish(value);
  };
  return iterator;
}
