import type { GraffitiObjectBase, JSONSchema } from "@graffiti-garden/api";
import type { RecordKind } from "../../../3-encodings/index.js";
import type { Receipt } from "./cache/index.js";
export { InvalidAnnouncement, handleReadFailure } from "./failures.js";
export {
  DeletionChecks,
  type DeletionHint,
  type DeletionEvidence,
} from "./deletion-checks.js";
export { AnnouncementCache } from "./cache/index.js";
export {
  DiscoveryCursor,
  mergeInboxStreams,
} from "./discovery/index.js";

/**
 * What to look for in one inbox and which verified objects to return.
 * Each inbox uses the same recipient and selection rules.
 */
export interface AnnouncementQuery<T extends GraffitiObjectBase = GraffitiObjectBase> {
  /** Get and delete request a URL. Discovery starts with channels or resumes a cursor. */
  readonly target:
    | { url: string; kind: RecordKind }
    | { channels: string[]; schema: JSONSchema }
    | { cursor: string };
  /** The signed-in actor, or null for a guest. */
  readonly recipient: string | null;
  readonly maxSize?: number;
  readonly refresh?: boolean;
  readonly signal?: AbortSignal;
  /** Select a verified object for this operation, or return undefined to skip it. */
  select(
    object: GraffitiObjectBase,
    channelAttestation: Uint8Array,
  ): Promise<T | undefined> | T | undefined;
}

/** The endpoint and optional credentials for one inbox in the Inboxes service. */
export type InboxAccess = {
  serviceEndpoint: string;
  token?: string;
  /** The owner of a personal inbox. Omitted for a shared inbox. */
  personalActor?: string;
};

// The same key may have been announced several times. Retired copies are
// useful for tombstones but cannot stand in for a newly verified announcement.
export function findCachedAnnouncement(
  inboxes: InboxAccess[],
  entries: Receipt[],
  storageKey: string,
) {
  const byInbox = Map.groupBy(
    entries.filter(
      (entry) => entry.status === "verified" && entry.storageKey === storageKey,
    ),
    (entry) => entry.inbox,
  );
  for (const inbox of inboxes) {
    const copies = byInbox.get(inbox.serviceEndpoint);
    if (!copies) continue;
    const cached = copies.map(({ id: messageId, payload }) => ({
      messageId,
      payload,
    }));
    return { inbox, cached };
  }
}
