import type { InboxAccess } from "../query.js";
import type { Receipt } from "./receipt-store.js";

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
