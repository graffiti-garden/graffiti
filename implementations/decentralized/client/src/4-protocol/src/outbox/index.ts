import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorTooLarge,
  type Graffiti,
  type GraffitiSession,
  type GraffitiLoginEvent,
  type GraffitiLogoutEvent,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";
import { PublicationQueue } from "./publication-queue.js";
import { OutboxStore, type Pending } from "./store.js";
import { UnloadWarning } from "./unload-warning.js";
import { PendingChanges } from "./view.js";
import { AlreadyDeleted, type Write } from "./types.js";
import { DeliveryProgress } from "./delivery-progress.js";
export { AlreadyDeleted, DeliveryProgress };

// With the backoff below, 34 attempts take about a day of continuous retries.
// Closing the app doesn't use up any attempts.
const MAX_ANNOUNCEMENT_ATTEMPTS = 34;
const MAX_RETRY_DELAY = 60 * 60 * 1000; // 1 hour
const INITIAL_RETRY_DELAY = 5000; // 5 seconds

/**
 * Save one pending change per URL and deliver it in the background.
 * The protocol supplies the data needed for delivery and can replace it
 * with `save` to tell a later attempt where to resume.
 *
 * Without persistent storage, wait for delivery before returning to the app.
 */
export class Outbox<T> {
  private readonly store: Promise<OutboxStore<T>>;
  readonly changes: PendingChanges<T>;
  private readonly sessions = new Map<string, GraffitiSession>();
  private readonly writes = new PublicationQueue((url) => this.run(url));
  private readonly unloadWarning = new UnloadWarning(this.writes.now);

  constructor(
    sessionEvents: Graffiti["sessionEvents"],
    private readonly deliver: {
      post(
        post: { object: GraffitiObjectBase; data: T },
        session: GraffitiSession,
        deliveryProgress: DeliveryProgress<T>,
      ): Promise<void>;
      delete(
        deletion: { object: GraffitiObjectBase; data?: T },
        session: GraffitiSession,
        deliveryProgress: DeliveryProgress<T>,
      ): Promise<GraffitiObjectBase>;
    },
    private readonly gracePeriod = 0,
  ) {
    if (!Number.isFinite(this.gracePeriod) || this.gracePeriod < 0)
      throw new TypeError("gracePeriod must be a nonnegative number of milliseconds");
    this.store = OutboxStore.open<T>();
    this.changes = new PendingChanges(this.store);
    sessionEvents.addEventListener("login", (event) => {
      const { session, error } = (event as GraffitiLoginEvent).detail;
      if (!error) void this.resume(session).catch(console.error);
    });
    sessionEvents.addEventListener("logout", (event) => {
      const { actor, error } = (event as GraffitiLogoutEvent).detail;
      if (!error) this.sessions.delete(actor);
    });
  }

  /** Resume saved work with the current login. Never store credentials with a post. */
  private async resume(session: GraffitiSession) {
    this.sessions.set(session.actor, session);
    const store = await this.store;
    if (!store.persistent) return;
    for (const write of await store.deadlines()) {
      if (write.actor === session.actor && !this.writes.has(write.url))
        this.schedule(write.url, write);
    }
  }

  private schedule(
    url: string,
    {
      due,
      retryAt,
      remainingDestinations,
    }: Pick<Pending<T>, "due" | "retryAt" | "remainingDestinations">,
  ) {
    // Don't keep warning on every page exit just because a recipient is offline.
    if (remainingDestinations) this.unloadWarning.remove(url);
    else this.unloadWarning.add(url, this.writes.deadline(due));
    this.writes.add(url, retryAt ?? due);
  }

  private async enqueue(
    store: OutboxStore<T>,
    write: Write<T>,
    session: GraffitiSession,
  ) {
    // Without persistent storage, wait for the write and try every inbox now.
    // Keep any missed sends in memory so flush can still retry them in this tab.
    if (!store.persistent) {
      const progress = new DeliveryProgress<T>(undefined, async (data) => {
        write.data = data;
      });
      if (write.tombstone) await this.deliver.delete(write, session, progress);
      else await this.deliver.post(write, session, progress);
      if (progress.failed.size) await store.saveMissedSends(write, progress.failed);
      else if (write.tombstone) await store.remove(write.object.url);
      return;
    }

    this.sessions.set(session.actor, session);
    const pending = await store.put(write, write.tombstone ? 0 : this.gracePeriod);
    this.schedule(write.object.url, pending);
  }

  async post(post: { object: GraffitiObjectBase; data: T }, session: GraffitiSession) {
    await this.enqueue(await this.store, post, session);
  }

  /** A flush skips the wait. Background delivery can retry a temporary failure. */
  private async run(url: string, flushAs?: GraffitiSession) {
    const store = await this.store;

    // Re-read after acquiring the lock. A different tab may have already
    // delivered, cancelled or rescheduled this URL.
    await store.lock(url, async () => {
      const pending = await store.get(url, flushAs?.actor);
      // Another tab may have paused the write while we were waiting.
      if (!pending || (pending.paused && !flushAs)) {
        this.writes.remove(url);
        this.unloadWarning.remove(url);
        return;
      }

      const { actor } = pending.object;
      const session = flushAs ?? this.sessions.get(actor);
      if (!session) {
        this.unloadWarning.remove(url);
        return;
      }
      if (session.actor !== actor) throw new GraffitiErrorForbidden();
      if (!flushAs && (pending.retryAt ?? pending.due) > Date.now()) {
        this.schedule(url, pending);
        return;
      }

      const deliveryProgress = new DeliveryProgress<T>(
        pending.remainingDestinations,
        (data) => store.checkpoint(pending, data),
      );
      this.writes.remove(url);
      try {
        if (pending.object.url !== url)
          throw new Error("Outbox entry does not match its URL");
        if (pending.tombstone)
          await this.deliver.delete(pending, session, deliveryProgress);
        else {
          await store.start(pending);
          await this.deliver.post(pending, session, deliveryProgress);
        }
        // If removing the write fails, don't repeat acknowledged sends.
        pending.remainingDestinations = [...deliveryProgress.failed];
        if (deliveryProgress.failed.size) {
          deliveryProgress.firstError ??= new Error("Destination no longer available");
          throw deliveryProgress.firstError;
        }
        await store.remove(url);
      } catch (error) {
        if (error instanceof AlreadyDeleted) {
          // Other 404s (such as a missing inbox) don't prove the post is gone.
          await store.cancel(pending, "deleted");
          if (flushAs) throw new GraffitiErrorNotFound(error.message);
          return;
        }

        // If we couldn't reach the bucket, try again in five seconds
        // without counting this as an attempt to reach the inboxes.
        let delay = INITIAL_RETRY_DELAY;
        const announcementFailed = deliveryProgress.firstError !== undefined;
        if (announcementFailed) {
          // Count one attempt even if several inboxes failed.
          const previousFailures = pending.announcementFailures ?? 0;
          pending.announcementFailures = previousFailures + 1;

          // Wait five seconds after the first failure, then double the wait
          // after each subsequent failure, up to an hour.
          delay = Math.min(
            INITIAL_RETRY_DELAY * 2 ** previousFailures,
            MAX_RETRY_DELAY,
          );
        } else if (!pending.tombstone && error instanceof GraffitiErrorTooLarge) {
          // The bucket rejected the upload. Retrying the same bytes won't help.
          await store.cancel(pending, "tooLarge");
          if (flushAs) throw error;
          console.warn("Post exceeds the storage bucket's size limit", error);
          return;
        }

        if (flushAs || (pending.announcementFailures ?? 0) >= MAX_ANNOUNCEMENT_ATTEMPTS) {
          // Keep the upload key and the destinations still awaiting confirmation.
          // Only another flush may resume this write, even after a reload.
          pending.paused = true;
          delete pending.retryAt;
          await store.update(pending);
          if (flushAs) throw error;
          console.warn("Announcement delivery attempt limit reached");
          return;
        }

        pending.retryAt = Date.now() + delay;
        await store.update(pending).catch(console.error);
        this.schedule(url, pending);
        throw error;
      } finally {
        if (!this.writes.has(url)) this.unloadWarning.remove(url);
      }
    });
  }

  /** Try any outstanding work for this URL now. */
  flush(url: string, session: GraffitiSession) {
    return this.unloadWarning.during(() => this.run(url, session));
  }

  /** Cancel a local post, or queue deletion using the last object we saw. */
  async delete(
    url: string,
    session: GraffitiSession,
    getObject: () => Promise<GraffitiObjectBase>,
  ) {
    const store = await this.store;
    return store.lock(url, async () => {
      const pending = await store.get(url);
      const object = pending?.object ?? (await getObject());
      if (object.actor !== session.actor) throw new GraffitiErrorForbidden();
      if (pending?.tombstone) throw new GraffitiErrorNotFound();
      if (pending && !pending.started) {
        // A cancellation during the grace period needs no network requests.
        await store.cancel(pending);
        this.writes.remove(url);
        this.unloadWarning.remove(url);
      } else {
        // Keep the original object so we can still announce its deletion
        // once the bucket copy is gone.
        await this.enqueue(
          store,
          {
            object,
            ...(pending ? { data: pending.data } : {}),
            tombstone: true,
          },
          session,
        );
      }
      return object;
    });
  }
}
