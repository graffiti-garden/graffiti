import type { RecordKind } from "../../../3-encodings/index.js";

/** The endpoint and optional credentials for one inbox in the Inboxes service. */
export type InboxAccess = {
  serviceEndpoint: string;
  token?: string;
  /** The owner of a personal inbox. Omitted for a shared inbox. */
  personalActor?: string;
};

/**
 * The reader and the limits on a single inbox search.
 */
export interface AnnouncementQuery {
  /** The signed-in actor, or null for a guest. */
  readonly recipient: string | null;
  readonly maxSize?: number;

  // Get and delete look for a particular URL and kind of record.
  readonly url?: string;
  /** The requested record kind. Defaults to an ordinary object. */
  readonly kind?: RecordKind;
  /** Require fresh bucket bytes even for a previously verified key. */
  readonly refreshBucket?: boolean;

  // Discovery can check these channels even if the announcement omits them.
  readonly channels?: string[];
  readonly signal?: AbortSignal;
  /** Only a continuation can owe a tombstone for a prior scan's result. */
  readonly isContinuation?: boolean;
}
