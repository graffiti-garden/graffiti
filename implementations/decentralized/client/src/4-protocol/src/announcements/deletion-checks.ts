import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { mapConcurrent } from "../../../0-shared/map-concurrent.js";
import type { RetryQueue } from "./discovery/index.js";

const MAX_CONCURRENT_CHECKS = 32;

/** An inbox hint, or a bucket miss encountered while reading an announcement. */
export interface DeletionHint {
  url: string;
  origin: string;
  missingKey?: string;
}

/** What we learned about one URL during this read. */
export class DeletionEvidence {
  /** A key whose current bytes we verified during this URL lookup. */
  freshlyVerifiedKey?: string;
  hasInboxHint = false;
  readonly missingKeys = new Set<string>();

  constructor(readonly url: string) {}

  observe({ deletionHint }: { deletionHint: DeletionHint }) {
    if (deletionHint.missingKey === undefined) this.hasInboxHint = true;
    else this.missingKeys.add(deletionHint.missingKey);
  }
}

/** Discovery groups the inboxes' reports by URL and retries failed checks. */
export class DeletionChecks {
  private readonly notices = new Map<
    string,
    { origin: string; evidence: DeletionEvidence }
  >();

  observe(result: { deletionHint: DeletionHint }) {
    const { url, origin } = result.deletionHint;
    let notice = this.notices.get(url);
    if (!notice) {
      notice = { origin, evidence: new DeletionEvidence(url) };
      this.notices.set(url, notice);
    }
    notice.evidence.observe(result);
  }

  /**
   * After discovery finishes reading the inboxes, check each reported URL
   * once. Only failed checks carry over to the next poll.
   */
  async *verify<T>(
    retries: RetryQueue<{ url: string; origin: string }>,
    check: (evidence: DeletionEvidence) => Promise<T | undefined>,
  ) {
    for (const deletionHint of retries.due.values()) this.observe({ deletionHint });

    const probe = async (url: string) => {
      const { origin, evidence } = this.notices.get(url)!;
      this.notices.delete(url);

      // Repeated hints must wait, but a bucket miss on the current key
      // can settle the question without another trip to the bucket.
      const waiting = retries.pending.has(url);
      if (waiting) {
        if (!evidence.missingKeys.size) return;
        evidence.hasInboxHint = false;
      }

      try {
        const result = await check(evidence);
        if (result === undefined) return;
        if (waiting) retries.pending.delete(url);
        return { result };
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
