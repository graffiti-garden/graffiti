import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { decode } from "@ipld/dag-cbor";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { compactMessage, compactInboxMessage, CompactInboxMessageSchema } from "../../../1-services/src/inboxes/compact.js";
import type { InboxMessage, InboxMessageBody } from "../../../1-services/index.js";
import { cacheBatch, createCache } from "./cache.js";

// One record per inbox query. Messages live in the separate message cache;
// this record tracks their IDs and where to continue fetching from the server.
export type CacheQueryValue = {
  // Server continuation state for the next page.
  cursor: string;
  // Identifies this local query history, not a server version. It stays the
  // same as pages arrive; a reset creates a new one so old caller cursors expire.
  version: string;
  // All message IDs fetched for this query so far, in order. A caller's
  // numSeen cursor indexes into this list to replay only unseen messages.
  messageIds: string[];
  waitTil?: number;
  // Changes on every cached page write, even if the page is empty and neither
  // messageIds nor cursor changes. A tab waiting on the query lock can use this
  // to detect and reuse a page fetched by another tab.
  generation: string;
  // Whether the server has another page; needed when reusing another tab's
  // cached page.
  hasMore: boolean;
};

// Callers use announcement identities; message key encoding and tables stay private.
export type MessageStore = {
  shared: boolean;
  getMessage(inboxUrl: string, messageId: string): Promise<InboxMessage | undefined>;
  getMessages(inboxUrl: string, messageIds: string[]): Promise<(InboxMessage | undefined)[]>;
  setMessages(inboxUrl: string, messages: InboxMessage[]): Promise<void>;
  deleteMessage(inboxUrl: string, messageId: string): Promise<void>;
  getQuery(key: string): Promise<CacheQueryValue | undefined>;
  setQuery(key: string, query: CacheQueryValue): Promise<void>;
  deleteQuery(key: string): Promise<void>;
};

function getMessageCacheKey(inboxUrl: string, messageId: string) {
  return `${encodeURIComponent(inboxUrl)}:${encodeURIComponent(messageId)}`;
}

export async function replayQuery(
  store: MessageStore,
  inboxUrl: string,
  messageIdsCacheKey: string,
  query: CacheQueryValue,
  numSeen = 0,
): Promise<InboxMessage[]> {
  const messages = await store.getMessages(
    inboxUrl,
    query.messageIds.slice(numSeen),
  );
  if (messages.some((message) => !message)) {
    // The query refers to messages that are no longer cached.
    try {
      await store.deleteQuery(messageIdsCacheKey);
    } catch {}
    throw new GraffitiErrorCursorExpired("Cache out of sync - restart discovery");
  }
  return messages as InboxMessage[];
}

export async function storeQueryPage(
  store: MessageStore,
  inboxUrl: string,
  messageIdsCacheKey: string,
  previous: CacheQueryValue | undefined,
  page: {
    results: InboxMessage[];
    cursor: string;
    hasMore: boolean;
    waitTil?: number;
  },
): Promise<CacheQueryValue> {
  // Save every message before advancing the query. Cache API writes are
  // atomic per entry, not per page; a partial failure must leave it retryable.
  await store.setMessages(inboxUrl, page.results);
  const query: CacheQueryValue = {
    cursor: page.cursor,
    version: previous?.version ?? crypto.randomUUID(),
    messageIds: [
      ...(previous?.messageIds ?? []),
      ...page.results.map(message => message.messageId),
    ],
    generation: crypto.randomUUID(),
    hasMore: page.hasMore,
  };
  // DAG-CBOR does not encode undefined, so omit an absent delay.
  if (page.waitTil !== undefined) query.waitTil = page.waitTil;
  await store.setQuery(messageIdsCacheKey, query);
  return query;
}

// Existing verification records hash the compact body, including its original field names.
export function encodeMessageBody(body: InboxMessageBody) {
  return graffitiToCBOR(compactMessage(body));
}

// Announcement bodies are immutable, even across queries.
async function checkPayload(previous: InboxMessage, next: InboxMessage) {
  const original = await encodeMessageBody(previous.body);
  const received = await encodeMessageBody(next.body);
  if (previous.messageId !== next.messageId || original.length !== received.length || !original.every((byte, i) => byte === received[i])) {
    throw new Error("Inbox changed an existing announcement");
  }
}

export async function createMessageStore(): Promise<MessageStore> {
  const messages = await createCache<InboxMessage>("graffiti-inbox-messages-v3", {
    encode: entry => graffitiToCBOR(compactInboxMessage(entry)),
    decode: bytes => CompactInboxMessageSchema.parse(decode(bytes)),
  });
  const queries = await createCache<CacheQueryValue>("graffiti-inbox-queries-v3");

  function getMessage(inboxUrl: string, id: string) {
    return messages.get(getMessageCacheKey(inboxUrl, id));
  }

  return {
    shared: messages.shared && queries.shared,
    getMessage,
    getMessages: (inboxUrl, ids) => messages.lock(() =>
      cacheBatch(ids, id => getMessage(inboxUrl, id)), "shared"),
    async setMessages(inboxUrl, entries) {
      if (!entries.length) return;
      await messages.lock(async () => {
        const cached = await cacheBatch(entries, ({ messageId }) => getMessage(inboxUrl, messageId));
        const missing = new Map<string, InboxMessage>();
        for (const [i, entry] of entries.entries()) {
          const previous = cached[i] ?? missing.get(entry.messageId);
          if (previous) await checkPayload(previous, entry);
          else missing.set(entry.messageId, entry);
        }
        // Pin hints belong to the current account. Only the ID and body are shared.
        await cacheBatch([...missing.values()], ({ messageId, body }) =>
          messages.set(getMessageCacheKey(inboxUrl, messageId), { messageId, body }));
      });
    },
    deleteMessage: (inboxUrl, messageId) => messages.lock(() => messages.delete(getMessageCacheKey(inboxUrl, messageId))),
    getQuery: key => queries.get(key),
    setQuery: (key, query) => queries.set(key, query),
    deleteQuery: key => queries.delete(key),
  };
}
