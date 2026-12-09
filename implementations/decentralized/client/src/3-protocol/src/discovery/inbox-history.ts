import type { JSONSchema } from "@graffiti-garden/api";
import { createInboxAdapters } from "../../../1-services/src/index.js";
import {
  type InboxMessage,
  type InboxPage,
  type InboxQuery,
  type PersonalInbox,
} from "../../../1-services/index.js";
import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { compileGraffitiObjectSchema } from "@graffiti-garden/api/utilities";
import { encode as dagCborEncode } from "@ipld/dag-cbor";
import {
  type infer as infer_,
  string,
  strictObject,
  looseObject,
  nonnegative,
  int,
  boolean,
  union,
} from "zod/mini";
import {
  createMessageStore,
  replayQuery,
  storeQueryPage,
} from "./message-store.js";
import type { MessageStore, CacheQueryValue } from "./message-store.js";

// A stalled tab should not make peers wait indefinitely. This only bounds
// lock acquisition; the HTTP client's deadline bounds the request afterward.
const INBOX_LOCK_WAIT_TIMEOUT_MS = 30_000;

export interface InboxReadOptions {
  refresh?: boolean;
}

export type InboxAccess = { role: "shared"; token?: string | null } | { role: "personal"; token: string };
type ReadPage = (query: InboxQuery, signal?: AbortSignal) => Promise<InboxPage>;

type StreamSource<Schema extends JSONSchema> = { options?: InboxReadOptions } & (
  | {
      kind: "query";
      inboxUrl: string;
      tags: Uint8Array[];
      schema: Schema;
      inboxToken?: string | null;
      readPage: ReadPage;
    }
  | {
      kind: "continue";
      inboxUrl: string;
      cursor: infer_<typeof CursorSchema>;
      inboxToken?: string | null;
      readPage: ReadPage;
    }
  | {
      kind: "export";
      inboxUrl: string;
      inboxToken: string;
      inbox: PersonalInbox;
    });

export class InboxHistory {
  constructor(
    protected readonly inboxes = createInboxAdapters(),
    private readonly openStore: () => Promise<MessageStore> = createMessageStore,
  ) {}
  protected store_: Promise<MessageStore> | null = null;
  protected get store() {
    if (!this.store_) {
      this.store_ = this.openStore();
    }
    return this.store_;
  }

  protected async withQueryLock<T>(
    messageIdsCacheKey: string,
    useLock: boolean,
    work: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!useLock) return work();

    // The lock follows one page of network and cache work; yielding cannot
    // prolong it.
    const timeout = AbortSignal.timeout(INBOX_LOCK_WAIT_TIMEOUT_MS);
    let acquired = false;
    try {
      return await window.navigator.locks.request(
        `graffiti:inbox:${messageIdsCacheKey}`,
        {
          mode: "exclusive",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
        async () => {
          acquired = true;
          return work();
        },
      );
    } catch (error) {
      if (!acquired && timeout.aborted) {
        throw new Error("Timed out waiting for another tab's inbox query", {
          cause: error,
        });
      }
      throw error;
    }
  }

  protected async *messageStreamer<Schema extends JSONSchema>(
    source: StreamSource<Schema>,
  ): MessageStream<Schema> {
    const { inboxUrl, inboxToken } = source;
    const type = source.kind === "export" ? "export" : "query";
    // Continuations carry their validated schema in the cursor; export uses
    // the empty schema.
    const objectSchema = (
      source.kind === "query"
        ? source.schema
        : source.kind === "continue" ? source.cursor.objectSchema : {}
    ) as Schema;
    const validator = await compileGraffitiObjectSchema(objectSchema);
    const body = source.kind === "query"
      ? new Uint8Array(dagCborEncode({ tags: source.tags, schema: source.schema }))
      : undefined;
    const refresh = source.options?.refresh !== false;
    const messageIdsCacheKey = source.kind === "continue"
      ? source.cursor.messageIdsCacheKey
      : await getQueryKey(inboxUrl, type, body, inboxToken);
    const cacheVersion = source.kind === "continue"
      ? source.cursor.version
      : undefined;
    // Open the store before holding a query lock.
    const store = await this.store;
    // TODO: implement locking in node as well, but not
    // high priority since most use will be in browser
    const useLock = typeof window !== "undefined" && store.shared;
    const initialQuery = await store.getQuery(messageIdsCacheKey);
    // Version identifies a query history; generation changes on each page
    // written to that history, including an empty page.
    let seenGeneration = initialQuery?.generation;
    let seenVersion = initialQuery?.version;
    let numSeen = source.kind === "continue" ? source.cursor.numSeen : 0;
    let firstPage = true;

    const requestPage = (cursor: string | undefined, signal?: AbortSignal) => {
      if (source.kind === "export") {
        return source.inbox.export(inboxUrl, source.inboxToken, cursor, signal);
      }
      if (cursor !== undefined) {
        return source.readPage({ cursor }, signal);
      }
      if (source.kind !== "query") throw new GraffitiErrorCursorExpired("Cursor is stale");
      return source.readPage({ tags: source.tags, schema: source.schema }, signal);
    };

    type Page = {
      query: CacheQueryValue;
      // Per-message pin hints stay out of the shared cache because
      // they are account-specific. Reattach them on replay to skip
      // redundant pins. Absent when this page is reused from cache.
      pinnedByMe?: Map<string, boolean>;
    };
    // Advance one page at most. Recheck the cache under the lock so a tab
    // waiting for another tab's fetch can reuse its result.
    const fetchPage = async (signal?: AbortSignal): Promise<Page> => {
      while (true) {
        signal?.throwIfAborted();
        const step = await this.withQueryLock(
          messageIdsCacheKey,
          useLock,
          async () => {
            signal?.throwIfAborted();
            // A different tab may have fetched a page while we waited for the lock.
            let query = await store.getQuery(messageIdsCacheKey);
            if (cacheVersion !== undefined && cacheVersion !== query?.version) {
              throw new GraffitiErrorCursorExpired("Cursor is stale");
            }
            if (query?.version !== seenVersion) {
              // A cache reset after this stream yielded messages would replay
              // them. Report the stale cursor as a midstream expiry instead.
              if (!firstPage) throw new GraffitiErrorCursorExpired("Cursor is stale");
              numSeen = 0;
            }
            if (query && query.generation !== seenGeneration) {
              return { query };
            }

            // Reuse only a completed query. An empty completed discovery is
            // useful saved state too; a missing/partial query must still fetch.
            if (!refresh && query?.hasMore === false) return { query };

            // A cached Retry-After should not keep other tabs waiting on this lock.
            if (query?.waitTil !== undefined && query.waitTil > Date.now()) {
              return { waitTil: query.waitTil };
            }

            // See if the cursor is still active by requesting the next batch.
            let batch: InboxPage;
            try {
              batch = await requestPage(query?.cursor, signal);
            } catch (error) {
              if (
                !(error instanceof GraffitiErrorCursorExpired && query?.cursor)
              ) {
                // Throttle failed initial pages, including body/decode failures,
                // so callers cannot poll in a tight loop. Release the lock first.
                if (firstPage && !signal?.aborted) {
                  return { initialFetchError: error };
                }
                throw error;
              }
              // Only an initial cached cursor is retried. A cursor that
              // expires midstream must be reported to the caller.
              if (!firstPage) throw error;

              // The cursor is stale. A continuation must report that to its caller.
              await store.deleteQuery(messageIdsCacheKey);
              if (cacheVersion !== undefined) throw error;
              query = undefined;
              numSeen = 0;
              batch = await requestPage(undefined, signal);
            }

            if (!batch.results.every(({ body }) => validator(body.object))) {
              throw new Error("Server returned data that does not match schema");
            }

            query = await storeQueryPage(store, inboxUrl, messageIdsCacheKey, query, batch);
            const pinnedByMe = new Map<string, boolean>();
            for (const { messageId, pinnedByMe: pinned } of batch.results) {
              if (pinned !== undefined) pinnedByMe.set(messageId, pinned);
            }
            return { query, pinnedByMe };
          },
          signal,
        );

        if ("initialFetchError" in step) {
          console.error(
            "Unexpected error in stream, waiting 5 seconds before continuing...",
          );
          await new Promise((resolve) => setTimeout(resolve, 5000));
          throw step.initialFetchError;
        }
        if ("waitTil" in step) {
          await waitFor(step.waitTil);
          continue;
        }
        return step;
      }
    };

    type PageResult = Page | { error: unknown };
    let nextPage: Promise<PageResult> | undefined;
    while (true) {
      const result = nextPage
        ? await nextPage
        : await fetchPage().catch((error: unknown) => ({ error }));
      nextPage = undefined;
      if ("error" in result) throw result.error;

      const query = result.query;
      // Replay all unseen messages after releasing the lock.
      const messages = await replayQuery(
        store,
        inboxUrl,
        messageIdsCacheKey,
        query,
        numSeen,
      );
      numSeen = query.messageIds.length;
      seenGeneration = query.generation;
      seenVersion = query.version;
      firstPage = false;
      // The current page's lock is released. Fetch the next page while the
      // caller processes these messages; closing the stream aborts that fetch.
      const prefetchController = new AbortController();
      if (query.hasMore) {
        // The caller may close before awaiting this request; handle rejection
        // here so an aborted prefetch does not become unhandled.
        nextPage = fetchPage(prefetchController.signal).catch((error: unknown) => ({ error }));
      }
      let consumedPage = false;
      try {
        for (const message of messages) {
          const object = message.body.object;
          if (!validator(object)) throw new GraffitiErrorCursorExpired("Cached message no longer matches discovery");
          const pinned = result.pinnedByMe?.get(message.messageId);
          yield {
            ...message,
            body: { ...message.body, object },
            ...(pinned === undefined ? {} : { pinnedByMe: pinned }),
          };
        }
        consumedPage = true;
      } finally {
        if (!consumedPage) prefetchController.abort();
      }

      if (!query.hasMore) {
        const outputCursor: infer_<typeof CursorSchema> = {
          numSeen,
          version: query.version,
          messageIdsCacheKey,
          objectSchema,
        };
        return JSON.stringify(outputCursor);
      }
    }
  }

  private queryReader(endpoint: string, access: InboxAccess): ReadPage {
    if (access.role === "personal") {
      const inbox = this.inboxes.personal(endpoint);
      return (query, signal) => inbox.query(endpoint, query, access.token, signal);
    }
    const inbox = this.inboxes.shared(endpoint);
    return (query, signal) => inbox.query(endpoint, query, access.token, signal);
  }

  query<Schema extends JSONSchema>(
    inboxUrl: string,
    tags: Uint8Array[],
    objectSchema: Schema,
    access: InboxAccess = { role: "shared" },
    options?: InboxReadOptions,
  ): MessageStream<Schema> {
    const readPage = this.queryReader(inboxUrl, access);
    // Snapshot the filters so the cache key and the later HTTP request agree.
    return this.messageStreamer<Schema>({
      kind: "query",
      inboxUrl,
      ...structuredClone({ tags, schema: objectSchema }),
      inboxToken: access.token,
      readPage,
      options,
    });
  }

  continueQuery<Schema extends JSONSchema = {}>(
    inboxUrl: string,
    cursor: string,
    access: InboxAccess = { role: "shared" },
    options?: InboxReadOptions,
  ): MessageStream<Schema> {
    const readPage = this.queryReader(inboxUrl, access);

    const decodedCursor = JSON.parse(cursor);
    const parsedCursor = CursorSchema.parse(decodedCursor);
    return this.messageStreamer<Schema>({
      kind: "continue",
      inboxUrl,
      cursor: parsedCursor,
      inboxToken: access.token,
      readPage,
      options,
    });
  }

  export(inboxUrl: string, inboxToken: string): MessageStream<{}> {
    const inbox = this.inboxes.personal(inboxUrl);
    return this.messageStreamer<{}>({
      kind: "export",
      inbox,
      inboxUrl,
      inboxToken,
    });
  }
}

const CursorSchema = strictObject({
  messageIdsCacheKey: string(),
  version: string(),
  numSeen: int().check(nonnegative()),
  objectSchema: union([looseObject({}), boolean()]),
});

export interface MessageStream<
  Schema extends JSONSchema,
> extends AsyncGenerator<InboxMessage<Schema>, string> {}

async function waitFor(waitTil?: number) {
  if (waitTil !== undefined) {
    const waitFor = waitTil - Date.now();
    if (waitFor > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitFor));
    }
  }
}

async function getQueryKey(
  inboxUrl: string,
  type: "query" | "export",
  body?: Uint8Array,
  inboxToken?: string | null,
): Promise<string> {
  const cacheIdData = dagCborEncode({
    inboxUrl,
    type,
    body: body ?? null,
    inboxToken: inboxToken ?? null,
  });
  return crypto.subtle
    .digest("SHA-256", new Uint8Array(cacheIdData))
    .then((bytes) =>
      Array.from(new Uint8Array(bytes))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(""),
    );
}
