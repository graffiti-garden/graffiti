import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { mapConcurrent } from "../../../0-shared/map-concurrent.js";
import type { RetryQueue } from "./discovery/index.js";

const MAX_CONCURRENT_CHECKS = 32;

/** A bucket miss rules out one key. A replay only tells us which key to check. */
export interface DeletionHint {
  url: string;
  origin: string;
  missingKey?: string;
  replayedKey?: string;
}

export interface DeletionEvidence {
  checkBucket: boolean;
  missing: Set<string>;
  replayed?: Set<string>;
  alternative?: string;
}

/**
 * One operation collects evidence across its inboxes. A bare URL asks
 * us to check the bucket. A 404 rules out only one key. Only failed
 * discovery checks need to be saved in the cursor for a later poll.
 */
export class DeletionChecks {
  private readonly notices = new Map<string, DeletionEvidence & { origin: string }>();
  private readonly alternatives = new Map<string, string>();

  observe(
    result:
      | { deletionHint: DeletionHint }
      | { recheckedKey: { url: string; key: string } },
  ) {
    // A freshly verified older key can take over if the current key is gone.
    // Seeing a live key alone does not require a deletion check.
    if ("recheckedKey" in result) {
      const { url, key } = result.recheckedKey;
      this.alternatives.set(url, key);
      return;
    }

    const { url, origin, missingKey, replayedKey } = result.deletionHint;
    let notice = this.notices.get(url);
    if (!notice) {
      notice = { origin, checkBucket: false, missing: new Set() };
      this.notices.set(url, notice);
    }
    if (missingKey !== undefined) notice.missing.add(missingKey);
    else if (replayedKey !== undefined) {
      notice.replayed ??= new Set();
      notice.replayed.add(replayedKey);
    } else notice.checkBucket = true;
  }

  /**
   * Get and delete need the evidence for just one URL.
   */
  take(url: string) {
    const hint = this.notices.get(url);
    if (!hint) return;
    this.notices.delete(url);
    return { ...hint, alternative: this.alternatives.get(url) };
  }

  /**
   * After discovery finishes reading the inboxes, check each reported URL
   * once. Only failed checks carry over to the next poll.
   */
  async *verify<T>(
    retries: RetryQueue<{ url: string; origin: string }>,
    check: (url: string, evidence: DeletionEvidence) => Promise<T | undefined>,
  ) {
    for (const deletionHint of retries.due.values()) this.observe({ deletionHint });

    const probe = async (url: string) => {
      const evidence = this.take(url)!;
      const { origin } = evidence;

      // Repeated hints must wait, but a bucket miss on the current key
      // can settle the question without another trip to the bucket.
      const waiting = retries.pending.has(url);
      if (waiting) {
        if (!evidence.missing.size) return;
        evidence.checkBucket = false;
        evidence.replayed = undefined;
      }

      try {
        const result = await check(url, evidence);
        if (result === undefined) return;
        if (waiting) retries.pending.delete(url);
        return { url, result, retried: waiting || retries.due.has(url) };
      } catch (cause) {
        if (cause instanceof GraffitiErrorCursorExpired) throw cause;
        retries.postpone({ url, origin });
        return {
          error: cause instanceof Error ? cause : new Error(String(cause)),
          origin,
        };
      }
    };
    // All announcements have arrived. Different URLs can now finish in any order.
    const checks = mapConcurrent(this.notices.keys(), MAX_CONCURRENT_CHECKS, probe);
    for await (const result of checks) if (result) yield result;
  }
}
