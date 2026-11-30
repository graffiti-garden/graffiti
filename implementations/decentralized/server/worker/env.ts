import type { Context } from "hono";

import type { StorageBucketDO } from "./api/storage-buckets/bucket-do";

export type Bindings = {
  ASSETS: Fetcher;
  DB: D1Database;
  STORAGE: R2Bucket;
  BUCKETS: DurableObjectNamespace<StorageBucketDO>;
  BASE_HOST: string;
  SHARED_INBOX_QE_URL?: string;
  SHARED_INBOX_QE_TOKEN?: string;
};

export function getOrigin(context: Context) {
  const url = new URL(context.req.url);
  // Account for vite redirect during development
  return url.protocol === "https:"
    ? `https://${url.host}`
    : "https://localhost:5173";
}
