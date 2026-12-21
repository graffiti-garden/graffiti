import type { GraffitiObjectBase } from "@graffiti-garden/api";
import type { InboxMessage } from "../../../1-services/index.js";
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

  /** The requested record kind. Defaults to an ordinary object. */
  readonly kind?: RecordKind;
  /** Require fresh bucket bytes even for a previously verified key. */
  readonly refreshBucket?: boolean;

  // Discovery can check these channels even if the announcement omits them.
  readonly channels?: string[];
}

/** The result of reading a post announcement, or undefined if we can skip it. */
export type AnnouncementResult =
  | {
      object: GraffitiObjectBase;
      /** The inbox message and storage key we used to resolve the object. */
      source: Omit<InboxMessage, "payload"> & {
        storageKey: string;
        refreshed: boolean;
      };
    }
  | { missingKey: string; wasVerified: boolean }
  | { error: Error }
  | undefined;
