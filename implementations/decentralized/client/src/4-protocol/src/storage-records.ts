import type { GraffitiObject, GraffitiPostObject } from "@graffiti-garden/api";
import type { JSONSchema } from "json-schema-to-ts";
import type { RecordKind } from "../../3-encodings/index.js";

export interface PreparedPost<Schema extends JSONSchema = {}> {
  object: GraffitiObject<Schema>;
  objectBytes: Uint8Array;
  allowedTickets?: Uint8Array[];
}

/** The location and proofs needed to announce a newly stored record. */
export interface StoredRecord {
  storageBucketKey: string;
  size: number;
  kind: RecordKind;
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
