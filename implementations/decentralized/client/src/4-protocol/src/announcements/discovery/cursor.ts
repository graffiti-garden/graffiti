import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  type JSONSchema,
} from "@graffiti-garden/api";
import {
  type infer as infer_,
  array,
  boolean,
  int,
  literal,
  looseObject,
  nonnegative,
  nullable,
  optional,
  record,
  strictObject,
  string,
  union,
  url,
} from "zod/mini";
import { DISCOVERY_CACHE_VERSION } from "../cache-version.js";
import type { RetryQueue } from "./retry-queue.js";

const retry = {
  url: string(),
  delay: int().check(nonnegative()),
  retryAt: int().check(nonnegative()),
};
const DeletionHintSchema = strictObject({ ...retry, origin: url() });
const PendingPostReadSchema = strictObject({ ...retry, id: string() });
const CursorSchema = strictObject({
  protocol: literal(DISCOVERY_CACHE_VERSION),
  scope: nullable(string()),
  deletionHints: array(DeletionHintSchema),
  inboxCursors: record(url(), string()),
  outbox: optional(string()),
  pendingPostReads: record(url(), array(PendingPostReadSchema)),
  channels: array(string()),
  schema: union([looseObject({}), boolean()]),
});

type Saved = infer_<typeof CursorSchema>;

/** Validate the cursor and its reader before looking up any inboxes. */
export function decodeDiscoveryCursor<Schema extends JSONSchema>(
  value: string,
  reader: string | null,
) {
  let saved: Saved;
  try {
    saved = CursorSchema.parse(JSON.parse(value));
  } catch {
    throw new GraffitiErrorCursorExpired("Invalid cursor");
  }
  if (saved.scope !== reader)
    throw new GraffitiErrorForbidden("Discovery reader changed");

  for (const endpoint of Object.keys(saved.pendingPostReads)) {
    if (!(endpoint in saved.inboxCursors))
      throw new GraffitiErrorCursorExpired("Missing inbox cursor");
  }

  // The cursor carries the schema used to start this typed stream.
  return { ...saved, schema: saved.schema as Schema };
}

/** Remember where we left off in one inbox. */
export class InboxPosition {
  next?: string;

  constructor(readonly previous?: string) {}

  /** The inbox returns its next cursor after the last message. */
  async *track<T>(messages: AsyncGenerator<T, { cursor: string }>) {
    this.next = (yield* messages).cursor;
  }
}

/** Save each inbox's position and pending reads together after verification. */
export function encodeDiscoveryCursor(
  query: Pick<Saved, "channels" | "schema" | "scope" | "outbox">,
  inboxPositions: Record<string, InboxPosition>,
  postRetries: Record<string, RetryQueue<{ id: string; url: string }>>,
  deletionRetries: RetryQueue<{ url: string; origin: string }>,
) {
  const inboxCursors: Saved["inboxCursors"] = {};
  const pendingPostReads: Saved["pendingPostReads"] = {};
  for (const [endpoint, position] of Object.entries(inboxPositions)) {
    // Don't advance past a message until we've checked it or saved a retry.
    // An interrupted query leaves its previous position and missed reads intact.
    const cursor = position.next ?? position.previous;
    if (cursor === undefined) continue;
    inboxCursors[endpoint] = cursor;
    const retries = postRetries[endpoint];
    const missed = position.next === undefined ? retries.original : retries.remaining;
    if (missed.length) pendingPostReads[endpoint] = missed;
  }

  return JSON.stringify({
    protocol: DISCOVERY_CACHE_VERSION,
    ...query,
    deletionHints: deletionRetries.remaining,
    inboxCursors,
    pendingPostReads,
  } satisfies Saved);
}
