import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorTooLarge,
} from "@graffiti-garden/api";
import { GraffitiErrorUnauthorized, type Inboxes } from "../../index.js";
import { createCache } from "../../../0-shared/cache.js";

type Operation = "pin" | "unpin";
type Transport = Pick<Inboxes, Operation>;

// Group nearby requests so that the transport can batch them. Limit how many
// promises we create at once even when resuming a large backlog after a reload.
const BATCH_SIZE = 128;
const BATCH_DELAY = 25;
const MAX_RETRY_DELAY = 60_000;

/** One inbox and grant. Persist the latest request for each message, never the token. */
export class PinQueue {
  private readonly pending;
  private readonly settled;
  // Cache storage may be unavailable or full. Keep unsaved changes for this tab.
  private readonly unsaved = new Map<string, Operation>();

  constructor(
    scope: string,
    private readonly endpoint: string,
    private readonly transport: Transport,
  ) {
    this.pending = createCache<Operation>(`graffiti-inbox-pending-${scope}`);
    this.settled = createCache<true>(`graffiti-inbox-pinned-${scope}`);
  }

  /**
   * Only local writes are on the caller's path. An opposite request replaces
   * any outstanding retry, even while the previous request is in flight.
   */
  async request(operation: Operation, id: string, token: string) {
    try {
      const [pending, settled] = await Promise.all([this.pending, this.settled]);
      const needed = await pending.lock(
        async () => {
          const previous = this.unsaved.get(id) ?? (await pending.get(id));
          if (previous === operation) return true;
          if (operation === "pin" && !previous && (await settled.has(id))) return false;
          await pending.set(id, operation);
          this.unsaved.delete(id);
          return true;
        },
        "exclusive",
        id,
      );
      if (!needed) return;
    } catch (error) {
      // A local storage or lock failure must not fail a post, read or deletion.
      this.unsaved.set(id, operation);
      console.warn("Could not persist inbox pin change:", error);
    }
    this.resume(token);
  }

  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private changed = false;
  private delay = 0;
  private resumeAt?: string;

  /** An authenticated read can pick up requests left by a closed tab. */
  resume(token: string) {
    if (this.running) {
      this.changed = true;
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run(token);
    }, this.delay || BATCH_DELAY);
  }

  private async send(id: string, operation: Operation, token: string) {
    try {
      await this.transport[operation](this.endpoint, id, token);
    } catch (error) {
      // Repeating a request for an expired ID is pointless, even on replay.
      if (error instanceof GraffitiErrorNotFound) return this.finish(id, operation);
      if (
        error instanceof GraffitiErrorUnauthorized ||
        error instanceof GraffitiErrorForbidden ||
        error instanceof GraffitiErrorTooLarge
      )
        return this.finish(id, operation, false);
      throw error;
    }
    await this.finish(id, operation);
  }

  private async run(token: string) {
    this.running = true;
    this.changed = false;
    let retry = false;
    try {
      const [pending, settled] = await Promise.all([this.pending, this.settled]);
      // Serialize background senders across tabs. The short locks that record
      // new requests use a different store and never wait for the network.
      await settled.lock(async () => {
        let ids = [...new Set([...(await pending.keys()), ...this.unsaved.keys()])];
        // Give later requests a turn before retrying a whole failed batch.
        if (this.resumeAt !== undefined) {
          const start = ids.indexOf(this.resumeAt);
          if (start > 0) ids = ids.slice(start).concat(ids.slice(0, start));
          this.resumeAt = undefined;
        }
        for (let i = 0; i < ids.length; i += BATCH_SIZE) {
          const batch = ids.slice(i, i + BATCH_SIZE);
          // Start the network calls together even if storage reads finish at
          // different times. The transport decides how to batch them on the wire.
          const operations = await Promise.all(
            batch.map((id) => this.unsaved.get(id) ?? pending.get(id)),
          );
          const results = await Promise.allSettled(
            operations.map((op, i) => op && this.send(batch[i], op, token)),
          );
          if (results.some((result) => result.status === "rejected")) retry = true;
          // Avoid sending the entire backlog to an offline inbox.
          if (results.every((result) => result.status === "rejected")) {
            this.resumeAt = ids[i + BATCH_SIZE];
            break;
          }
        }
      });
    } catch (error) {
      console.warn("Could not process inbox pins:", error);
      retry = true;
    } finally {
      this.running = false;
      this.delay = retry ? Math.min(this.delay * 2 || 1000, MAX_RETRY_DELAY) : 0;
      if (retry || this.changed) this.resume(token);
    }
  }

  private async finish(
    id: string,
    operation: Operation,
    remember = operation === "pin",
  ) {
    const [pending, settled] = await Promise.all([this.pending, this.settled]);
    await pending.lock(
      async () => {
        // A later request may have changed direction while we waited for the inbox.
        if ((this.unsaved.get(id) ?? (await pending.get(id))) !== operation) return;
        if (remember) {
          // An evicted marker costs at most another idempotent request.
          await settled.set(id, true).catch(() => {});
        } else {
          await settled.delete(id);
        }
        await pending.delete(id);
        this.unsaved.delete(id);
      },
      "exclusive",
      id,
    );
  }
}
