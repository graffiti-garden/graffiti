import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import type { CacheEntry } from "./cache/index.js";
import type { DeletionHint } from "./deletion-checks.js";

/** This message is untrustworthy. Other messages in the same inbox can still be read. */
export class InvalidAnnouncement extends Error {}

/**
 * Decide how a single failed read affects this search and the next one.
 * Only a confirmed absence can retire a key. Only discovery can retry a read.
 */
export async function handleReadFailure(
  cause: unknown,
  { url, message, save }: CacheEntry,
  byUrl: boolean,
): Promise<
  { error: Error; retryUrl?: string } | { deletionHint: DeletionHint } | undefined
> {
  if (cause instanceof GraffitiErrorNotFound) {
    // A miss disqualifies this message. Check which key is current after
    // other announcements in this search have finished verifying.
    await save("missing");
    return {
      deletionHint: { url, origin: message.inbox, missingKey: message.storageKey },
    };
  }
  if (cause instanceof InvalidAnnouncement || cause instanceof GraffitiErrorTooLarge) {
    await save("invalid");
    if (cause instanceof InvalidAnnouncement) throw cause;
    throw new InvalidAnnouncement("Invalid inbox object", { cause });
  }

  // A URL lookup has no cursor. Discovery records the failed attempt even
  // when another read just succeeded. The next poll can use that success.
  const error = cause instanceof Error ? cause : new Error(String(cause));
  if (byUrl) return { error };
  const status = await save("pending");
  if (status === "deleted") return { deletionHint: { url, origin: message.inbox } };
  if (status !== "invalid") return { error, retryUrl: url };
}
