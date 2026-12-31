import { DATABASE_NOW_MS, EXPIRED_MESSAGE_SQL } from "./retention";
import type { Context } from "hono";
import type { Bindings } from "../../env";
import {
  encode as dagCborEncode,
  decode as dagCborDecode,
} from "@ipld/dag-cbor";
import { HTTPException } from "hono/http-exception";
import { LRUCache } from "lru-cache";
import z from "zod";
import { Validator, type Schema } from "@cfworker/json-schema";
import { GraffitiBytesJSONSchema, type GraffitiObjectBase } from "@graffiti-garden/api";
import { byteArraysToBlobs } from "@graffiti-garden/api/utilities";
import { randomBase64, encodeBase64 } from "../../app/auth/utils";

const INBOX_QUERY_LIMIT = 100;
const INBOX_INFO_CACHE_CAPACITY = 1000;

const GraffitiObjectSchema = z
  .object({
    value: z.looseObject({}),
    channels: z.array(z.string()),
    allowed: z.array(z.url()).nullable().optional(),
    url: z.url(),
    actor: z.url(),
  })
  .strict();
export const Uint8ArraySchema = z
  .custom<Uint8Array>((v): v is Uint8Array => v instanceof Uint8Array)
  .openapi({
    type: "string",
    description: "A byte array",
  });
export const TagsSchema = z
  .array(Uint8ArraySchema)
  .refine(
    (tags) => {
      const unique = new Set(tags.map(encodeBase64));
      return unique.size === tags.length;
    },
    {
      message: "Tags must be unique",
    },
  )
  .openapi({
    description:
      "A set of per-message tags. A message can only be queried by specifying one of its tags",
  });
export const MessageSchema = z
  .object({
    t: TagsSchema,
    o: GraffitiObjectSchema,
    m: Uint8ArraySchema,
  })
  .strict();

export const PINNED_BY_ME_KEY = "p";
export const QueryMessageSchema = z.object({
  id: z.string(),
  m: MessageSchema,
  [PINNED_BY_ME_KEY]: z.boolean().openapi({
    description: "Whether the authenticated account pins this entry. False for anonymous queries.",
  }),
});

type InboxMessageRow = {
  message_seq: number;
  message_id: string;
  tags: number[];
  object_cbor: number[];
  metadata: number[];
  pinned_by_me: number;
};

// Only convert byte strings and timestamps if the query asks for them.
function objectForQuery(object: GraffitiObjectBase) {
  let value: GraffitiObjectBase["value"] | undefined;
  return {
    ...object,
    get value() { return value ??= byteArraysToBlobs(object.value); },
    // Derive timestamps here so we can also filter messages already in the inbox.
    get timestamps() {
      const timestamps: Record<string, number> = Object.create(null);
      for (const [name, field] of Object.entries(object.value)) {
        if (typeof field !== "string") continue;
        const time = Date.parse(field);
        // As in ajv-formats, skip comparisons at the Unix epoch or if parsing fails.
        if (time) timestamps[name] = time;
      }
      return timestamps;
    },
  };
}

function readMessagePage(
  rows: InboxMessageRow[],
  sinceSeq: number,
  limit: number,
  validator?: Validator,
) {
  const results: z.infer<typeof QueryMessageSchema>[] = [];
  let lastSeq = sinceSeq;
  for (const row of rows.slice(0, limit)) {
    // Advance the cursor even when the query skips this message.
    lastSeq = row.message_seq;
    const object = dagCborDecode<GraffitiObjectBase>(new Uint8Array(row.object_cbor));
    if (validator && !validator.validate(objectForQuery(object)).valid) continue;
    const message = MessageSchema.parse({
      t: dagCborDecode(new Uint8Array(row.tags)),
      o: object,
      m: dagCborDecode(new Uint8Array(row.metadata)),
    });
    results.push({
      id: row.message_id,
      m: message,
      [PINNED_BY_ME_KEY]: row.pinned_by_me === 1,
    });
  }
  return { results, lastSeq, hasMore: rows.length > limit };
}

const inboxInfoCache = new LRUCache<
  string,
  { value: { accountId: number; inboxSeq: number } | null }
>({ max: INBOX_INFO_CACHE_CAPACITY });

async function getInboxInfo(
  context: Context<{ Bindings: Bindings }>,
  inboxId: string,
) {
  if (inboxId === "shared")
    return {
      accountId: 0,
      inboxSeq: 0,
    };

  const cached = inboxInfoCache.get(inboxId);

  if (cached) {
    return cached.value;
  } else {
    const result = await context.env.DB.prepare(
      "SELECT account_id, inbox_seq FROM inboxes WHERE inbox_id = ?",
    )
      .bind(inboxId)
      .first<{ account_id: number; inbox_seq: number }>();

    const output = result
      ? {
          accountId: result.account_id,
          inboxSeq: result.inbox_seq,
        }
      : null;

    inboxInfoCache.set(inboxId, { value: output });

    return output;
  }
}

export async function sendMessage(
  context: Context<{ Bindings: Bindings }>,
  inboxId: string,
  message: z.infer<typeof MessageSchema>,
  messageId_?: string,
) {
  // Determine if the inbox is under the account's control,
  // which identifies its owner for authenticated operations
  const info = await getInboxInfo(context, inboxId);
  if (!info) {
    throw new HTTPException(404, { message: "Inbox not found" });
  }
  const inboxSeq = info.inboxSeq;

  // Hash the message to prevent inserting duplicates
  const operationBytes = dagCborEncode({ inboxSeq, ...message });
  const messageHash = await crypto.subtle.digest(
    "SHA-256",
    operationBytes as Uint8Array<ArrayBuffer>,
  );

  const messageId = messageId_ ?? randomBase64();
  const database = context.env.DB;

  // Arrival, sequence allocation, and tag indexing commit together. A query
  // cannot advance past a message whose tags have not yet been inserted.
  const statements = [
    // Remove an expired copy of the message so a resend gets a fresh position in discovery.
    // Non-expired copies, including pinned entries, remain for deduplication below.
    database
      .prepare(`
        DELETE FROM inbox_messages AS m
        WHERE hash = ? AND ${EXPIRED_MESSAGE_SQL}
      `)
      .bind(messageHash),

    // Skip duplicates before INSERT: ignoring a conflict would still advance
    // the message_seq counter. Keep the stored message_id and created_at.
    database
      .prepare(`
        INSERT INTO inbox_messages (
          message_id,
          hash,
          inbox_seq,
          tags,
          object_cbor,
          metadata,
          created_at
        )
        SELECT ?, ?, ?, ?, ?, ?, ${DATABASE_NOW_MS}
        WHERE NOT EXISTS (
          SELECT 1 FROM inbox_messages WHERE hash = ?
        )
        RETURNING message_id
      `)
      .bind(
        messageId,
        messageHash,
        inboxSeq,
        dagCborEncode(message.t),
        dagCborEncode(message.o),
        dagCborEncode(message.m),
        messageHash,
      ),

    // Insert all the tags for the message
    database
      .prepare(`
        INSERT INTO inbox_message_tags (message_seq, inbox_seq, tag)
        SELECT m.message_seq, m.inbox_seq, unhex(t.value)
        FROM inbox_messages m CROSS JOIN json_each(?) t
        WHERE m.hash = ?
        ON CONFLICT (message_seq, tag) DO NOTHING
      `)
      .bind(JSON.stringify(message.t.map((tag) => tag.toHex())), messageHash),

    // Return the stored ID, which may belong to a previous copy of the message if it was resent.
    database
      .prepare("SELECT message_id FROM inbox_messages WHERE hash = ?")
      .bind(messageHash),
  ];

  // Execute in order as one transaction; any failure rolls back every step.
  const results = await database.batch<{ message_id: string }>(statements);
  const stored = results[results.length - 1].results[0];
  if (!stored) {
    throw new HTTPException(500, { message: "Message was not stored" });
  }

  // The second statement (INSERT ... RETURNING) returns a row only for a new message.
  return {
    messageId: stored.message_id,
    created: results[1].results.length > 0,
  };
}

export async function queryMessages(
  context: Context<{ Bindings: Bindings }>,
  inboxId: string,
  tags: Uint8Array[],
  objectSchema: Schema | boolean,
  accountId?: number,
  sinceSeq: number = 0,
  limit: number = INBOX_QUERY_LIMIT,
) {
  if (tags.length === 0)
    return { results: [], hasMore: false, lastSeq: sinceSeq };

  let validator: Validator;
  try {
    validator = new Validator(objectSchema, "2020-12");
    // cfworker's `required` sees the inherited Blob.size. `maxProperties` counts
    // own keys, so it excludes every decoded JSON record with a `size` property.
    validator.addSchema(
      { type: "object", required: ["size"], maxProperties: 0 },
      GraffitiBytesJSONSchema.$ref,
    );
  } catch (error) {
    throw new HTTPException(400, {
      message: `Error compiling schema: ${error instanceof Error ? error.message : "unknown"}`,
    });
  }

  const info = await getInboxInfo(context, inboxId);
  if (!info || !(info.accountId === accountId || info.accountId === 0)) {
    throw new HTTPException(403, {
      message: "Cannot query someone else's inbox",
    });
  }
  const inboxSeq = info.inboxSeq;

  const sql = [
    `WITH message_candidates AS (
      SELECT DISTINCT t.message_seq
      FROM inbox_message_tags t
      WHERE t.inbox_seq = ? AND t.tag IN (${tags.map(() => "?").join(", ")})
        AND t.message_seq > ?
      ORDER BY t.message_seq ASC
    )
    SELECT
      m.message_seq,
      m.message_id,
      m.tags,
      m.object_cbor,
      m.metadata,`,
    accountId
      ? `EXISTS (SELECT 1 FROM inbox_message_pins p
          WHERE p.message_seq = m.message_seq AND p.account_id = ?) AS pinned_by_me`
      : `0 AS pinned_by_me`,
    `FROM message_candidates c
    JOIN inbox_messages m
      ON m.message_seq = c.message_seq
    WHERE NOT (${EXPIRED_MESSAGE_SQL})`,
    `ORDER BY m.message_seq ASC
    LIMIT ?`,
  ].join("\n");

  const bindings = [
    inboxSeq,
    ...tags,
    sinceSeq,
    ...(accountId ? [accountId] : []),
    limit + 1,
  ];

  const res = await context.env.DB.prepare(sql)
    .bind(...bindings)
    .all<InboxMessageRow>();
  return readMessagePage(res.results, sinceSeq, limit, validator);
}

export async function setMessagePins(
  context: Context<{ Bindings: Bindings }>,
  inboxId: string,
  messageIds: string[],
  accountId: number,
  pinned: boolean,
) {
  const info = await getInboxInfo(context, inboxId);
  if (!info || !(info.accountId === accountId || info.accountId === 0)) {
    throw new HTTPException(403, { message: "Cannot pin messages in someone else's inbox" });
  }
  const ids = [...new Set(messageIds)];
  // JSON keeps a batch within D1's bound-parameter limit.
  const encodedIds = JSON.stringify(ids);
  if (!pinned) {
    // Removing one's own pin is idempotent, even after an entry disappears.
    await context.env.DB.prepare(`
      DELETE FROM inbox_message_pins
      WHERE account_id = ? AND message_seq IN (
        SELECT message_seq FROM inbox_messages
        WHERE inbox_seq = ? AND message_id IN (SELECT value FROM json_each(?))
      )
    `).bind(accountId, info.inboxSeq, encodedIds).run();
    return;
  }

  const matching = `SELECT m.message_seq FROM inbox_messages m
    WHERE m.inbox_seq = ? AND m.message_id IN (SELECT value FROM json_each(?))
      AND NOT (${EXPIRED_MESSAGE_SQL})`;
  // Validate and insert in one transaction. A batch with any missing ID pins
  // nothing; retrying a successful batch leaves the existing pins unchanged.
  const [, count] = await context.env.DB.batch<{ count: number }>([
    context.env.DB.prepare(`
      INSERT INTO inbox_message_pins (message_seq, account_id)
      SELECT message_seq, ? FROM (${matching})
      WHERE (SELECT COUNT(*) FROM (${matching})) = ?
      ON CONFLICT (message_seq, account_id) DO NOTHING
    `).bind(accountId, info.inboxSeq, encodedIds, info.inboxSeq, encodedIds, ids.length),
    // The deadline may pass between statements; a successful pin keeps its row live.
    context.env.DB.prepare(`SELECT COUNT(*) AS count FROM (${matching})`)
      .bind(info.inboxSeq, encodedIds),
  ]);
  if (count.results[0]?.count !== ids.length) {
    throw new HTTPException(404, { message: "Message not found" });
  }
}

export async function exportMessages(
  context: Context<{ Bindings: Bindings }>,
  inboxId: string,
  accountId: number,
  sinceSeq: number = 0,
) {
  const info = await getInboxInfo(context, inboxId);
  if (info?.inboxSeq === 0) {
    throw new HTTPException(403, {
      message: "Cannot export from the shared inbox",
    });
  }
  if (!info || info.accountId !== accountId) {
    throw new HTTPException(403, {
      message: "Cannot export from someone else's inbox",
    });
  }
  const inboxSeq = info.inboxSeq;

  const res = await context.env.DB.prepare(
    `
    SELECT
      m.message_seq,
      m.message_id,
      m.tags,
      m.object_cbor,
      m.metadata,
      EXISTS (SELECT 1 FROM inbox_message_pins p
        WHERE p.message_seq = m.message_seq AND p.account_id = ?) AS pinned_by_me
    FROM inbox_messages m
    WHERE inbox_seq = ? AND m.message_seq > ?
    ORDER BY m.message_seq ASC
    LIMIT ?
  `,
  )
    .bind(accountId, inboxSeq, sinceSeq, INBOX_QUERY_LIMIT + 1)
    .all<InboxMessageRow>();
  return readMessagePage(res.results, sinceSeq, INBOX_QUERY_LIMIT);
}
