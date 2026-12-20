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
import { RetryQueue } from "./retry-queue.js";
import { DISCOVERY_CACHE_VERSION } from "../cache-version.js";

const retry = {
  url: string(),
  delay: int().check(nonnegative()),
  retryAt: int().check(nonnegative()),
};
const PendingHintSchema = strictObject({ ...retry, origin: url() });
const PendingReadSchema = strictObject({ ...retry, id: string() });
const CursorSchema = strictObject({
  protocol: literal(DISCOVERY_CACHE_VERSION),
  scope: nullable(string()),
  hints: array(PendingHintSchema),
  cursors: record(url(), string()),
  outbox: optional(string()),
  pending: record(url(), array(PendingReadSchema)),
  channels: array(string()),
  schema: union([looseObject({}), boolean()]),
});

/** Each inbox has its own position in the same channel query. */
export class DiscoveryCursor<Schema extends JSONSchema> {
  readonly isContinuation: boolean;
  readonly outbox?: string;
  readonly cursors: Record<string, string>;
  private readonly pending: Record<string, infer_<typeof PendingReadSchema>[]>;
  readonly deletionRetries;

  constructor(
    readonly channels: string[],
    readonly schema: Schema,
    previous?: infer_<typeof CursorSchema>,
  ) {
    this.isContinuation = previous !== undefined;
    this.outbox = previous?.outbox;
    this.cursors = previous?.cursors ?? {};
    this.pending = previous?.pending ?? {};
    // A deletion check covers a URL across all inboxes. Each missed object
    // read needs the specific message that carried its key and proofs.
    this.deletionRetries = new RetryQueue<{ url: string; origin: string }>(
      previous?.hints ?? [],
      (hint) => hint.url,
    );
  }

  static parse<Schema extends JSONSchema>(cursor: string, recipient: string | null) {
    let saved: infer_<typeof CursorSchema>;
    try {
      saved = CursorSchema.parse(JSON.parse(cursor));
    } catch {
      throw new GraffitiErrorCursorExpired("Invalid cursor");
    }
    if (saved.scope !== recipient)
      throw new GraffitiErrorForbidden("Discovery reader changed");

    for (const endpoint of Object.keys(saved.pending)) {
      if (!(endpoint in saved.cursors))
        throw new GraffitiErrorCursorExpired("Missing inbox cursor");
    }

    // The cursor carries the schema used to start this typed stream.
    return new DiscoveryCursor<Schema>(saved.channels, saved.schema as Schema, saved);
  }

  validateInboxes(inboxes: { serviceEndpoint: string }[]) {
    for (const endpoint of Object.keys(this.cursors)) {
      if (!inboxes.some((inbox) => inbox.serviceEndpoint === endpoint)) {
        throw new GraffitiErrorForbidden("Cursor does not match actor's inboxes");
      }
    }
  }

  /**
   * An inbox can advance past an unavailable bucket. Retry only the missed
   * reads, alongside new arrivals. Commit both together when the stream
   * finishes so an interrupted read leaves its previous position intact.
   */
  beginInbox(endpoint: string) {
    const retries = new RetryQueue<{ id: string; url: string }>(
      this.pending[endpoint] ?? [],
      (read) => read.id,
    );
    return {
      due: retries.due.values(),
      postpone(id: string, url: string) {
        retries.postpone({ id, url });
      },
      advance: (cursor: string) => {
        this.cursors[endpoint] = cursor;
        if (retries.pending.size)
          this.pending[endpoint] = [...retries.pending.values()];
        else delete this.pending[endpoint];
      },
    };
  }

  encode(recipient: string | null, outbox?: string) {
    return JSON.stringify({
      protocol: DISCOVERY_CACHE_VERSION,
      scope: recipient,
      hints: [...this.deletionRetries.pending.values()],
      channels: this.channels,
      cursors: this.cursors,
      outbox,
      pending: this.pending,
      schema: this.schema,
    } satisfies infer_<typeof CursorSchema>);
  }
}
