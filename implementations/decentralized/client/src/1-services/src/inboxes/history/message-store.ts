import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import type { InboxMessage } from "../../../index.js";
import { CACHE_BATCH_SIZE, cacheBatch, createCache } from "../../../../0-shared/cache.js";
import { equalBytes } from "../../../../0-shared/equal-bytes.js";

export const inboxCacheName = (store: string) => `graffiti-inbox-v2-${store}`;

function messageCacheKey(scope: string, id: string) {
  return `${encodeURIComponent(scope)}:${encodeURIComponent(id)}`;
}

// A query's checkpoint stays small. IDs and immutable bodies live separately.
export type CacheQueryValue = {
  // Only completed streams have a cursor. A reset starts a new version.
  cursor: string;
  version: string;
  count: number;
  generation: string;
};

// A replay can recover the body, but only a fresh read knows the account's pin.
export type MessageBody = Pick<InboxMessage, "messageId" | "payload">;

export type MessageStore = Awaited<ReturnType<typeof createMessageStore>>;

/** Load one block of IDs and one batch of bodies at a time, releasing the lock before yielding. */
export async function* replayQuery(
  store: MessageStore,
  scope: string,
  messageIdsCacheKey: string,
  query: CacheQueryValue,
  numSeen = 0,
): AsyncGenerator<MessageBody> {
  try {
    for await (const ids of store.idBlocks(query, numSeen)) {
      for (let start = 0; start < ids.length; start += CACHE_BATCH_SIZE) {
        const batch = ids.slice(start, start + CACHE_BATCH_SIZE);
        const messages = await store.getMessages(scope, batch);
        if (!messages.every((message) => message !== undefined))
          throw new GraffitiErrorCursorExpired("Missing inbox message");
        yield* messages;
      }
    }
  } catch (error) {
    // Missing IDs or bodies invalidate the offsets. A temporary read error
    // leaves the saved query intact, even if earlier batches were delivered.
    if (error instanceof GraffitiErrorCursorExpired)
      await store.deleteQuery(messageIdsCacheKey, query.version).catch(() => {});
    throw error;
  }
}

/** Publish the checkpoint only after every body in the stream is cached. */
export async function commitQuery(
  store: MessageStore,
  key: string,
  previous: CacheQueryValue | undefined,
  ids: string[],
  cursor: string,
): Promise<CacheQueryValue> {
  const current = await store.getQuery(key);
  let start = previous?.count ?? 0;
  if (current?.generation !== previous?.generation) {
    // Two tabs may finish at different points in the same append-only stream.
    // Keep the longer history, but never combine a reset or conflicting IDs.
    if (!current || (previous && previous.version !== current.version))
      throw new GraffitiErrorCursorExpired("Inbox history was reset");
    let matched = 0;
    for await (const block of store.idBlocks(current, start)) {
      for (const id of block) {
        if (matched === ids.length) return current;
        if (ids[matched] !== id)
          throw new GraffitiErrorCursorExpired("Inbox history changed during a read");
        matched++;
      }
    }
    if (matched === ids.length) return current;
    ids = ids.slice(matched);
    start = current.count;
  }

  const query = {
    cursor,
    version: current?.version ?? crypto.randomUUID(),
    generation: crypto.randomUUID(),
    count: start + ids.length,
  };
  // A partial write never advances the committed count. A retry overwrites
  // only the uncommitted suffix, so existing cursors still see the old prefix.
  if (ids.length) await store.appendIds(key, query.version, start, ids);
  await store.setQuery(key, query);
  return query;
}

const BLOCK_SIZE = 256;

export async function createMessageStore() {
  const messages = await createCache<MessageBody>(inboxCacheName("messages"));
  const queries = await createCache<CacheQueryValue>(inboxCacheName("queries"));
  const blocks = await createCache<string[]>(inboxCacheName("query-ids"));

  // Positions address fixed-size blocks within one lifetime of a query.
  // Polling at the end of history never needs to load an ID block.
  async function* idBlocks({ version, count }: CacheQueryValue, start: number) {
    for (let pos = start; pos < count; ) {
      const offset = pos % BLOCK_SIZE;
      const block = await blocks.get(`${version}/${pos - offset}`);
      const end = Math.min(BLOCK_SIZE, count - pos + offset);
      if (!block || block.length < end)
        throw new GraffitiErrorCursorExpired("Missing inbox history");
      yield block.slice(offset, end);
      pos += end - offset;
    }
  }

  async function deleteQuery(key: string, version?: string) {
    const current = await queries.get(key);
    if (!current || (version && current.version !== version)) return;
    await queries.delete(key);
    for (let pos = 0; pos < current.count; pos += BLOCK_SIZE)
      await blocks.delete(`${current.version}/${pos}`);
  }

  async function appendIds(key: string, version: string, start: number, ids: string[]) {
    let pos = start - (start % BLOCK_SIZE);
    for (let i = 0; i < ids.length; pos += BLOCK_SIZE) {
      const offset = Math.max(0, start - pos);
      const blockKey = `${version}/${pos}`;
      const block = offset ? await blocks.get(blockKey) : [];
      if (!block || block.length < offset) {
        await deleteQuery(key, version);
        throw new GraffitiErrorCursorExpired("Missing inbox history");
      }
      const extra = ids.slice(i, i + BLOCK_SIZE - offset);
      await blocks.set(blockKey, block.slice(0, offset).concat(extra));
      i += extra.length;
    }
  }

  function getMessage(scope: string, id: string) {
    return messages.get(messageCacheKey(scope, id));
  }

  return {
    shared: messages.shared && queries.shared && blocks.shared,
    idBlocks,
    appendIds,
    getMessage,
    getMessages: (scope: string, ids: string[]) =>
      messages.lock(() => cacheBatch(ids, (id) => getMessage(scope, id)), "shared"),
    async setMessages(scope: string, batch: InboxMessage[]) {
      if (!batch.length) return;
      // Check IDs under one lock, then write missing bodies concurrently.
      // Pin hints belong to a reader and must never enter this shared store.
      await messages.lock(async () => {
        const first = new Map<string, MessageBody>();
        for (const entry of batch) {
          if (!first.has(entry.messageId)) first.set(entry.messageId, entry);
        }
        await cacheBatch([...first.values()], async ({ messageId, payload }) => {
          const previous = await getMessage(scope, messageId);
          if (previous) first.set(messageId, previous);
          else
            await messages.set(messageCacheKey(scope, messageId), {
              messageId,
              payload,
            });
        });
        for (const { messageId, payload } of batch) {
          const previous = first.get(messageId)!;
          if (
            previous.messageId !== messageId ||
            !equalBytes(previous.payload, payload)
          )
            throw new Error("Inbox changed an existing announcement");
        }
      });
    },
    // Used by tests to simulate eviction of an individual message.
    deleteMessage: (scope: string, messageId: string) =>
      messages.lock(() => messages.delete(messageCacheKey(scope, messageId))),
    getQuery: (key: string) => queries.get(key),
    setQuery: (key: string, query: CacheQueryValue) => queries.set(key, query),
    deleteQuery,
  };
}
