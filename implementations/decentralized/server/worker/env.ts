import type { Context } from "hono";

import type { Bucket } from "./api/storage-buckets/bucket-do";

export type Bindings = {
  ASSETS: Fetcher;
  DB: D1Database;
  PASSWORD_LIMITER: RateLimit;
  STORAGE: R2Bucket;
  BUCKETS: DurableObjectNamespace<Bucket>;
  BASE_HOST: string;
};

export function getOrigin(context: Context) {
  const url = new URL(context.req.url);
  // Account for vite redirect during development
  return url.protocol === "https:"
    ? `https://${url.host}`
    : "https://localhost:5173";
}
