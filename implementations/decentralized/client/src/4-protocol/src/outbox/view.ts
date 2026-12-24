import {
  GraffitiErrorCursorExpired,
  GraffitiErrorNotFound,
  type GraffitiSession,
  type GraffitiObjectStreamEntry,
  type GraffitiObjectStreamError,
  type GraffitiObjectStreamTombstone,
  type GraffitiReadOptions,
  type JSONSchema,
} from "@graffiti-garden/api";
import {
  compileGraffitiObjectSchema,
  isActorAllowedGraffitiObject,
  maskGraffitiObject,
  fitsMaxSize,
} from "@graffiti-garden/api/utilities";
import {
  type infer as infer_,
  enum as oneOf,
  int,
  nonnegative,
  record,
  strictObject,
  string,
} from "zod/mini";
import { OUTBOX_VERSION, type OutboxStore } from "./store.js";

const CursorSchema = strictObject({
  version: int(),
  sequence: int().check(nonnegative()),
  // Only optimistic changes still awaiting confirmation need to survive a poll.
  pending: record(string(), oneOf(["pending", "deleting"])),
});
type Cursor = infer_<typeof CursorSchema>;

/** Combine pending local changes with ordinary Graffiti reads. */
export class PendingChanges<T> {
  constructor(private readonly store: Promise<OutboxStore<T>>) {}

  /** Return the pending post, or hide the remote copy of a pending deletion. */
  async get(url: string, session?: GraffitiSession | null) {
    const store = await this.store;
    if (!store.persistent) return;
    const pending = await store.get(url);
    // Once only notifications remain, a local copy could hide a remote deletion.
    if (!pending || pending.remainingDestinations) return;
    if (pending.tombstone || !isActorAllowedGraffitiObject(pending.object, session))
      throw new GraffitiErrorNotFound("Object not found");
    return pending.object;
  }

  /** Include local writes before reading inboxes and reconcile their confirmations. */
  async *merge<Schema extends JSONSchema>(
    inboxes: AsyncIterable<
      | GraffitiObjectStreamEntry<Schema>
      | GraffitiObjectStreamTombstone
      | GraffitiObjectStreamError
    >,
    query: { channels: string[]; schema: Schema; outbox?: string },
    { session, maxSize, refresh }: GraffitiReadOptions,
  ) {
    const store = await this.store;
    let previous: Cursor | undefined;
    if (query.outbox !== undefined) {
      try {
        previous = CursorSchema.parse(JSON.parse(query.outbox));
      } catch {
        throw new GraffitiErrorCursorExpired();
      }
      // Without outstanding local results the inbox cursors are sufficient,
      // even on a device where persistent storage is unavailable.
      if (!store.persistent || previous.version !== OUTBOX_VERSION) {
        if (Object.keys(previous.pending).length)
          throw new GraffitiErrorCursorExpired();
        previous = undefined;
      }
    }
    if (!store.persistent) {
      yield* inboxes;
      return;
    }

    const validate = await compileGraffitiObjectSchema<Schema>(query.schema);
    type State = "pending" | "deleting" | "published" | "deleted";
    const states = new Map<string, State>(Object.entries(previous?.pending ?? {}));
    const isDeleted = (state?: State) => state === "deleting" || state === "deleted";
    const isPending = (state: State) => state === "pending" || state === "deleting";
    function accept(url: string, state: State) {
      const previous = states.get(url);
      // A pending deletion hides the backend's still-live object.
      if (state === "published" && isDeleted(previous)) return false;
      // Do not replay an older optimistic entry after its acknowledgement.
      if (state === "pending" && previous) return false;
      if (state === "deleting" && previous === "deleted") return false;
      states.set(url, state);
      return !previous || isDeleted(previous) !== isDeleted(state);
    }
    let sequence = previous?.sequence;
    async function* localChanges(store: OutboxStore<T>, since?: number) {
      const local = await store.read(since, query.channels).catch((error) => {
        // Only readers still waiting for an acknowledgement depend on the
        // local change log. Others can read the current pending writes.
        if (
          !(error instanceof GraffitiErrorCursorExpired) ||
          [...states.values()].some(isPending)
        )
          throw error;
        return store.read(undefined, query.channels);
      });
      for (const { object: original, state } of local.entries) {
        if ("channels" in original) {
          if (!original.channels.some((channel) => query.channels.includes(channel)))
            continue;
          // Checking who can read a post only needs its author and allowed list.
          const post = "value" in original ? original : { ...original, value: {} };
          if (!isActorAllowedGraffitiObject(post, session)) continue;
        } else if (states.get(original.url) !== "pending") continue;

        // Without the value we can't check the schema or return a tombstone.
        // If this happened during the initial search, leave the cursor before
        // this change so we can expire it on continuation.
        if (!("value" in original)) {
          if (!previous) return;
          throw new GraffitiErrorCursorExpired("Missing deleted object");
        }
        const object = maskGraffitiObject(original, query.channels, session?.actor);
        if (!validate(object)) continue;
        if (!(await fitsMaxSize(object, maxSize))) {
          states.delete(object.url);
          continue;
        }
        const deleted = isDeleted(state);
        const accepted = accept(object.url, state);
        // Initial discovery hides queued deletions without announcing tombstones.
        if (accepted && !(since === undefined && deleted))
          yield deleted ? { object, tombstone: true as const } : { object };
      }
      sequence = local.sequence;
    }
    yield* localChanges(store, sequence);

    // Check which posts had already left the outbox before asking the inboxes.
    // A post delivered during this poll might only show up on the next one.
    let awaitingConfirmation: string[] = [];
    if (previous && refresh !== false) {
      const posts = Object.keys(previous.pending).filter(
        (url) => states.get(url) === "pending",
      );
      if (posts.length) {
        const undelivered = await store.undeliveredUrls();
        awaitingConfirmation = posts.filter((url) => !undelivered.has(url));
      }
    }

    let failed = false;
    for await (const entry of inboxes) {
      if (entry.error) {
        failed = true;
        yield entry;
      } else if (entry.tombstone) {
        const { url } = entry.object;
        // A tombstone can confirm our own deletion. Otherwise leave room
        // for a replacement key to restore the object during the same poll.
        if (isDeleted(states.get(url))) states.set(url, "deleted");
        else {
          states.delete(url);
          yield entry;
        }
      } else if (accept(entry.object.url, "published")) yield entry;
    }
    // Include changes accepted while the inboxes were being read.
    yield* localChanges(store, sequence);

    // Another device can delete a post before we ever see its announcement.
    // If a successful poll found neither the object nor a tombstone for a
    // post we showed locally, start over instead of showing it indefinitely.
    if (!failed && awaitingConfirmation.some((url) => states.get(url) === "pending"))
      throw new GraffitiErrorCursorExpired("Missing pending post");

    return JSON.stringify({
      version: OUTBOX_VERSION,
      sequence,
      pending: Object.fromEntries([...states].filter(([, state]) => isPending(state))),
    });
  }
}
