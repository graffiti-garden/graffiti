import type { GraffitiPostObject } from "@graffiti-garden/api";
import {
  MAX_STORAGE_OVERHEAD,
  type RecordKind,
  type StorageReference,
} from "../../3-encodings/index.js";

/**
 * The outbox saves this data alongside the object. Once the bucket accepts
 * the bytes we only need the remaining fields to retry the announcement.
 */
export interface PostData {
  recordBytes?: Uint8Array;
  storageReference: StorageReference;
  kind?: RecordKind;
  allowedTickets?: Uint8Array[];
}

// Posting and estimating the posted size must use exactly the same fields.
// Channels are a set. An empty allowed list means only the author has access.
export function postFields({ value, channels, allowed }: GraffitiPostObject<{}>) {
  return {
    value,
    channels: [...new Set(channels)],
    ...(allowed ? { allowed } : {}),
  };
}

/**
 * Bound the download before fetching the record. The reader's masked object
 * and the stored record contain the same value, with different metadata.
 */
export function maxRecordBytes(maxSize = Infinity) {
  return maxSize + MAX_STORAGE_OVERHEAD;
}
