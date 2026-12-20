import type { GraffitiObjectBase } from "@graffiti-garden/api";

/** Data is serializable. Only the implementation gives it meaning. */
export type Write<T> =
  | { object: GraffitiObjectBase; data: T; tombstone?: false }
  | { object: GraffitiObjectBase; data?: T; tombstone: true };

/** The operation has been superseded by a confirmed deletion. */
export class AlreadyDeleted extends Error {}
