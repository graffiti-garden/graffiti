import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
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

// Give unreachable destinations a day, backing off to one attempt per hour.
const DELIVERY_WINDOW = 24 * 60 * 60 * 1000;
const MAX_RETRY_DELAY = 60 * 60 * 1000;
const RETRY_DELAY = 5000;

/**
 * Save one pending change per URL and deliver it in the background.
 * The protocol supplies the data needed for delivery and can replace it
 * with `save` to tell a later attempt where to resume.
 *
 * Without persistent storage, wait for delivery before returning to the app.
 */
export class Outbox<T> {
  private readonly store: Promise<OutboxStore<T> | undefined>;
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
        deliveryProgress?: DeliveryProgress<T>,
      ): Promise<void>;
      delete(
        deletion: { object: GraffitiObjectBase; data?: T },
        session: GraffitiSession,
        deliveryProgress?: DeliveryProgress<T>,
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
    if (!store) return;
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
    this.sessions.set(session.actor, session);
    const pending = await store.put(write, write.tombstone ? 0 : this.gracePeriod);
    this.schedule(write.object.url, pending);
  }

  async post(post: { object: GraffitiObjectBase; data: T }, session: GraffitiSession) {
    const store = await this.store;
    if (store) await this.enqueue(store, post, session);
    else await this.deliver.post(post, session);
  }

  /** A flush skips the wait. Background delivery can retry a temporary failure. */
  private async run(url: string, flushAs?: () => GraffitiSession) {
    const store = await this.store;
    if (!store) return;

    // Re-read after acquiring the lock. A different tab may have already
    // delivered, cancelled or rescheduled this URL.
    await store.lock(url, async () => {
      const pending = await store.get(url);
      if (!pending) {
        this.writes.remove(url);
        this.unloadWarning.remove(url);
        return;
      }

      const { actor } = pending.object;
      const session = flushAs ? flushAs() : this.sessions.get(actor);
      if (!session) {
        this.unloadWarning.remove(url);
        return;
      }
      if (session.actor !== actor) throw new GraffitiErrorForbidden();
      if (!flushAs && (pending.retryAt ?? pending.due) > Date.now()) {
        this.schedule(url, pending);
        return;
      }

      const expired =
        pending.expiresAt !== undefined && Date.now() >= pending.expiresAt;
      const deliveryProgress = new DeliveryProgress<T>(
        pending.remainingDestinations,
        (data) => store.checkpoint(pending, data),
      );
      this.writes.remove(url);
      try {
        if (expired) throw new Error("Announcement delivery expired");

        if (pending.object.url !== url)
          throw new Error("Outbox entry does not match its URL");
        if (pending.tombstone)
          await this.deliver.delete(pending, session, deliveryProgress);
        else {
          await store.start(pending);
          await this.deliver.post(pending, session, deliveryProgress);
        }
        if (deliveryProgress.failed.size) {
          pending.remainingDestinations = [...deliveryProgress.failed];
          throw (
            deliveryProgress.firstError ?? new Error("Destination no longer available")
          );
        }
        await store.remove(url);
      } catch (error) {
        if (error instanceof AlreadyDeleted) {
          // Other 404s (such as a missing inbox) don't prove the post is gone.
          await store.cancel(pending);
          if (flushAs) throw new GraffitiErrorNotFound(error.message);
          return;
        }

        if (flushAs || expired) {
          // Stop retrying. A lost reply does not prove the write failed.
          // Once storage was deleted, only the hint can be outstanding.
          if (pending.tombstone && pending.remainingDestinations)
            await store.remove(url);
          else await store.cancel(pending, "uncertain");
          if (flushAs) throw error;
          console.warn("Announcement delivery expired");
          return;
        }

        // Time spent waiting for the bucket doesn't use up the delivery window.
        const now = Date.now();
        if (deliveryProgress.failed.size) pending.expiresAt ??= now + DELIVERY_WINDOW;
        if (pending.expiresAt !== undefined) {
          pending.delay = pending.delay
            ? Math.min(pending.delay * 2, MAX_RETRY_DELAY)
            : RETRY_DELAY;
          pending.retryAt = Math.min(now + pending.delay, pending.expiresAt);
        } else pending.retryAt = now + RETRY_DELAY;
        await store.update(pending).catch(console.error);
        this.schedule(url, pending);
        throw error;
      } finally {
        if (!this.writes.has(url)) this.unloadWarning.remove(url);
      }
    });
  }

  /** An already completed write needs no session. */
  flush(url: string, currentSession: () => GraffitiSession) {
    return this.unloadWarning.during(() => this.run(url, currentSession));
  }

  /** Cancel a local post, or queue deletion using the last object we saw. */
  async delete(
    url: string,
    session: GraffitiSession,
    getObject: () => Promise<GraffitiObjectBase>,
  ) {
    const store = await this.store;
    if (!store) return this.deliver.delete({ object: await getObject() }, session);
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
