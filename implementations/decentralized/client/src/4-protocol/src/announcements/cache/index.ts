import {
  createReceiptStore,
  type Message,
  type MessageId,
  type Receipt,
} from "./receipt-store.js";
import { createCache } from "../../../../0-shared/cache.js";
import { discoveryCacheName } from "../cache-version.js";

export { findCachedAnnouncement } from "./lookup.js";
export type { Message, Receipt } from "./receipt-store.js";

type CheckResult = "pending" | "invalid" | "missing" | "verified";

/** A verification and its result belong to the same reader and inbox message. */
export interface CacheEntry {
  readonly url: string;
  readonly message: Message;
  /** A previous download is acceptable only for a verified copy at the current key. */
  readonly canUseCachedBytes: boolean;
  /** Keep past proof for deletion checks even when a fresh read is required. */
  readonly wasVerified: boolean;
  /** Return the status that won if another read finished in the meantime. */
  save(result: CheckResult): Promise<Receipt["status"]>;
}

function readerKey(url: string, scope: string | null) {
  return JSON.stringify([scope, url]);
}

/** Keep announcement IDs and verification receipts. The bucket owns the bytes. */
export class AnnouncementCache {
  private readonly store = createReceiptStore();
  private readonly published = createCache<{ inbox: string; id: string }[]>(
    discoveryCacheName("published-announcements"),
  );

  // If this reader saw the URL but the receipt is gone, a continuation
  // must expire instead of silently skipping a deletion.
  private readonly seen = createCache<true>(discoveryCacheName("verified-readers"));

  /**
   * Remember our own announcements for cleanup, even before we read them.
   * These IDs alone cannot establish that an object exists.
   */
  async rememberPublished(url: string, actor: string, inbox: string, id: string) {
    try {
      const store = await this.published;
      const key = readerKey(url, actor);
      await store.lock(
        async () => {
          const copies = (await store.get(key)) ?? [];
          if (copies.some((copy) => copy.inbox === inbox && copy.id === id)) return;
          await store.set(key, [...copies, { inbox, id }]);
        },
        "exclusive",
        key,
      );
    } catch (error) {
      console.warn("Could not remember a published announcement for cleanup:", error);
    }
  }

  /** Only URL lookup and deletion need to enumerate the copies of an object. */
  async lookupUrl(url: string, recipient: string | null) {
    const records = await this.store.open(url);
    const { entries, missing } = await records.all(recipient);
    const messages = entries.filter((entry) => entry.verified);
    const { storageKey } = records;
    if (storageKey === null) {
      for (const message of messages) message.status = "deleted";
    }

    return {
      entries: messages,
      storageKey,
      hasMissingReceipts:
        missing ||
        (messages.length === 0 &&
          (await (await this.seen).has(readerKey(url, recipient)))),
    };
  }

  /**
   * Collect each known ID once per inbox. Keep verification receipts for
   * tombstones, but discard the extra IDs saved at publication.
   */
  async takeDeletedIds(url: string, recipient: string) {
    const ids = new Map<string, Set<string>>();
    const { storageKey, entries } = await this.lookupUrl(url, recipient);
    if (storageKey !== null) return ids;

    const store = await this.published;
    const key = readerKey(url, recipient);
    const published = await store.lock(
      async () => {
        const saved = await store.get(key);
        if (saved) await store.delete(key);
        return saved ?? [];
      },
      "exclusive",
      key,
    );

    for (const { inbox, id } of [...published, ...entries]) {
      const group = ids.get(inbox) ?? new Set<string>();
      group.add(id);
      ids.set(inbox, group);
    }
    return ids;
  }

  /** Recover the original payload for a postponed read. */
  async payload(url: string, id: MessageId) {
    const records = await this.store.open(url);
    return (await records.get(id))?.payload;
  }

  /**
   * Open one exact copy. A second search can encounter the same missing key
   * through a message it never verified. Replay the miss, but only verified
   * copies returned by lookupUrl can supply the contents of a tombstone.
   * On a cache miss the caller verifies the record and saves the outcome
   * through the same entry. No lock is held during the bucket read.
   */
  async open(
    url: string,
    message: Message,
    { refresh = false } = {},
  ): Promise<CacheEntry | { deleted: true } | undefined> {
    const records = await this.store.open(url);
    let prior = await records.get(message);
    if (prior?.status === "invalid") return;
    // A new copy, a postponed check or an explicit refresh can supply fresh
    // evidence after deletion. Replaying a known copy cannot.
    const afterDeletion = records.storageKey === null;
    if (afterDeletion && prior && prior.status !== "pending" && !refresh)
      return { deleted: true };
    // A refresh can check a forgotten key, but must not displace a known live key.
    if (!afterDeletion && prior?.status === "deleted") {
      // A concurrent read may have saved the 404 before retiring this key.
      if (records.storageKey === message.storageKey) return { deleted: true };
      if (!refresh || records.storageKey !== undefined) return;
      prior = undefined;
    }
    const wasVerified = prior?.status === "verified" && !afterDeletion;
    const canUseCachedBytes =
      wasVerified && !refresh && records.storageKey === message.storageKey;

    // Recheck this exact message under the lock before updating it.
    const save = (result: CheckResult) =>
      this.store.update<Receipt["status"]>(url, async (records) => {
        const { scope, storageKey } = message;
        const previous = await records.get(message);
        if (previous?.status === "invalid") return previous.status;

        // A 404 disqualifies this copy. Keep any verified disclosures in
        // case a continuation needs to retract a previously delivered object.
        if (result === "missing") {
          const entry: Receipt = { ...(previous ?? message), status: "deleted" };
          await records.set(entry);
          return entry.status;
        }

        let entry: Receipt;
        if (result !== "verified") {
          // A failed read cannot undo proof we already have.
          if (previous && (previous.verified || result === "pending"))
            return previous.status;
          entry = { ...message, status: result };
        } else {
          // A download that began before deletion cannot undo it. Only a
          // new check against storage can establish a live location again.
          if (records.storageKey === null && !afterDeletion) return "deleted";

          const seen = await this.seen;
          const key = readerKey(url, scope);
          if (!(await seen.has(key))) await seen.set(key, true);
          // Only a new announcement can replace a live key. Rechecking a
          // known copy during rotation gives no information about key order.
          if (!wasVerified || records.storageKey === undefined)
            records.storageKey = storageKey;
          // Keep the original receipt when rechecking a live copy.
          if (previous?.status === "verified" && !afterDeletion) return previous.status;
          entry = { ...message, status: "verified", verified: true };
        }
        await records.set(entry);
        return entry.status;
      });
    return {
      url,
      message,
      canUseCachedBytes,
      wasVerified,
      save,
    };
  }

  /** Retire the missing key. Return true only if the URL is now deleted. */
  async retireKey(url: string, storageKey?: string, replacement?: string) {
    return this.store.update(url, async (records) => {
      if (records.storageKey === null) return true;
      if (storageKey !== undefined && records.storageKey !== storageKey) return false;
      records.storageKey = replacement ?? null;
      return replacement === undefined;
    });
  }

  /** Forget this attempt's key locally. Other devices only see the missing bytes. */
  async forgetProvisionalKey(url: string, storageKey: string) {
    await this.store.update(url, async (records) => {
      if (records.storageKey === storageKey) records.storageKey = undefined;
    });
  }
}
