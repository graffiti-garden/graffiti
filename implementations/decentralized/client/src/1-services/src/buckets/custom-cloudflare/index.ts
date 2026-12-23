import { BucketDownloads } from "../downloads.js";
import type { StorageBuckets as StorageBucketsAPI, StorageReadOptions } from "../../../index.js";
import {
  fetchWithErrorHandling,
  writeWithRetry,
  getAuthorizationEndpoint,
  verifyHTTPSEndpoint,
} from "../../common/custom-cloudflare/http.js";
import { string, array, object, optional, nullable } from "zod/mini";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";

// All batch-capable bucket servers accept these transport limits.
const BATCH_KEYS = 32; // total number of keys in a batch request
const BATCH_TOTAL_VALUE_BYTES = 1024 * 1024; // total response limit
const SMALL_REQUEST_TIMEOUT_MS = 30_000;
// Missing values have no HTTP freshness lifetime on this server. Keep a
// small, short-lived cache for callers who explicitly allow stale reads.
const MISS_TTL_MS = 60_000;
const MAX_MISSES = 256;

// Keep this at 0: Chromium can delay positive timers (even 2 ms) by ~1 s in
// hidden cross-origin guard iframes. Zero uses its immediate timer queue,
// while still batching reads queued before the callback.
// https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/scheduler/main_thread/frame_scheduler_impl.cc#L466-L479
//
// In the future, A worker-based timer might be able to add a short collection
// window to batch gets together (2-5ms or something) but it could be complicated
// and its effectiveness and overhead would need to be measured first.
const BATCH_WAIT_MS = 0;

function batchWidth(maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return 0;
  if (maxBytes === 0) return BATCH_KEYS;
  return Math.min(BATCH_KEYS, Math.floor(BATCH_TOTAL_VALUE_BYTES / maxBytes));
}

function valueUrl(endpoint: string, key: string) {
  return `${endpoint}/value/${encodeURIComponent(key)}`;
}

type PendingGet = {
  key: string;
  maxBytes: number;
  resolve: (value: Uint8Array) => void;
  reject: (reason: unknown) => void;
};
type BatchQueue = { requests: PendingGet[]; timer?: ReturnType<typeof setTimeout> };

export class StorageBuckets implements StorageBucketsAPI {
  getAuthorizationEndpoint = getAuthorizationEndpoint;
  private readonly queues = new Map<string, BatchQueue>();
  private readonly unsupportedBatchEndpoints = new Set<string>();
  // A batch holds at least two values. Cache each eligible value by key
  // because the browser cannot reuse one result from a batched POST.
  // Larger values always travel by GET and use the browser HTTP cache.
  private readonly downloads = new BucketDownloads(BATCH_TOTAL_VALUE_BYTES / 2);
  private readonly misses = new Map<string, number>();
  private readonly inFlight = new Map<string, Map<string, Promise<Uint8Array>>>();

  private async write(url: string, request: Parameters<typeof writeWithRetry>[1]) {
    // A read started before or during a write may have seen the old value.
    // Detach it even if the server applied the write but the response was lost.
    this.inFlight.delete(url);
    this.misses.delete(url);
    try {
      await writeWithRetry(url, request);
      if (request.method === "PUT") await this.downloads.forget(url);
    } finally {
      this.inFlight.delete(url);
      this.misses.delete(url);
    }
  }

  async put(
    storageBucketEndpoint: string,
    key: string,
    value: Uint8Array,
    authorizationToken: string,
  ): Promise<void> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
    // A large upload can take longer than the deadline for small requests.
    await this.write(valueUrl(storageBucketEndpoint, key), {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        Authorization: `Bearer ${authorizationToken}`,
      },
      body: value.slice(),
    });
  }

  async delete(
    storageBucketEndpoint: string,
    key: string,
    authorizationToken: string,
  ): Promise<void> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
    await this.write(valueUrl(storageBucketEndpoint, key), {
      method: "DELETE",
      signal: AbortSignal.timeout(SMALL_REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${authorizationToken}`,
      },
    });
  }

  async has(endpoint: string, key: string) {
    // The batch route accepts a zero-byte limit. Empty values fit, nonempty
    // values exceed it, and missing keys have their own per-key result.
    try {
      await this.get(endpoint, key, { maxBytes: 0 });
      return true;
    } catch (error) {
      if (error instanceof GraffitiErrorNotFound) return false;
      if (error instanceof GraffitiErrorTooLarge) return true;
      throw error;
    }
  }

  async get(
    storageBucketEndpoint: string,
    key: string,
    { maxBytes, refresh = true }: StorageReadOptions = {},
  ): Promise<Uint8Array> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
    // A key the worker cannot store must not invalidate a batch of other reads.
    if (!key || key.length > 255 || key === "." || key === "..")
      throw new GraffitiErrorNotFound("Value not found");
    // Share identical reads. A refresh must never join a request that can
    // reuse cached bytes, and each caller must keep its own byte limit.
    const policy = `${refresh}:${maxBytes ?? ""}`;
    const url = valueUrl(storageBucketEndpoint, key);
    if (!refresh && (this.misses.get(url) ?? 0) > Date.now())
      throw new GraffitiErrorNotFound("Value not found");
    let reads = this.inFlight.get(url);
    if (!reads) {
      reads = new Map();
      this.inFlight.set(url, reads);
    }
    const pending = reads.get(policy);
    if (pending) return (await pending).slice();

    // Identical reads share the cache lookup as well as the download.
    const options = { maxBytes, refresh };
    const read = this.downloads.read(
      url,
      options,
      () => this.download(storageBucketEndpoint, key, options),
      () => this.inFlight.get(url) === reads,
    );
    reads.set(policy, read);
    try {
      const bytes = await read;
      this.misses.delete(url);
      return bytes;
    } catch (error) {
      // A presence check must leave previously cached bytes available to
      // rebuild a deletion notice. Only remember misses for cacheable reads.
      if (error instanceof GraffitiErrorTooLarge) this.misses.delete(url);
      if (
        !refresh &&
        error instanceof GraffitiErrorNotFound &&
        this.inFlight.get(url) === reads
      ) {
        if (this.misses.size >= MAX_MISSES)
          this.misses.delete(this.misses.keys().next().value!);
        this.misses.set(url, Date.now() + MISS_TTL_MS);
      }
      throw error;
    } finally {
      reads.delete(policy);
      if (!reads.size && this.inFlight.get(url) === reads) this.inFlight.delete(url);
    }
  }

  private download(endpoint: string, key: string, options: StorageReadOptions) {
    const { maxBytes, refresh = true } = options;
    if (
      maxBytes === undefined ||
      batchWidth(maxBytes) < 2 ||
      this.unsupportedBatchEndpoints.has(endpoint)
    )
      return this.getOne(endpoint, key, options);

    // Cache misses can batch too. Keep refreshes separate and preserve
    // the caller's HTTP cache policy if we fall back to an individual GET.
    // Group nearby byte limits so callers who know the exact size of each
    // value can still batch reads. The largest limit is less than twice the
    // smallest. Presence checks stay separate.
    const sizeClass = maxBytes ? 2 ** Math.ceil(Math.log2(maxBytes)) : 0;
    const group = JSON.stringify([endpoint, sizeClass, refresh]);
    const queue: BatchQueue = this.queues.get(group) ?? { requests: [] };
    const flush = () => {
      this.queues.delete(group);
      void this.getBatch(endpoint, queue.requests, refresh);
    };
    return new Promise<Uint8Array>((resolve, reject) => {
      queue.requests.push({ key, maxBytes, resolve, reject });
      if (queue.requests.length === batchWidth(sizeClass)) {
        clearTimeout(queue.timer);
        flush();
      } else if (queue.timer === undefined) {
        this.queues.set(group, queue);
        queue.timer = setTimeout(flush, BATCH_WAIT_MS);
      }
    });
  }

  private async getBatch(
    endpoint: string,
    requests: PendingGet[],
    refresh: boolean,
  ) {
    const getIndividually = () => {
      for (const { key, maxBytes, resolve, reject } of requests)
        void this.getOne(endpoint, key, { maxBytes, refresh }).then(resolve, reject);
    };
    const maxBytes = Math.max(...requests.map((request) => request.maxBytes));
    // has() requests a fresh read with a zero-byte limit. Even one such
    // check can avoid downloading the value. Ordinary single reads use GET.
    const checkingPresence = maxBytes === 0 && refresh;
    if (
      (requests.length === 1 && !checkingPresence) ||
      this.unsupportedBatchEndpoints.has(endpoint)
    )
      return getIndividually();

    try {
      const response = await fetch(`${endpoint}/values`, {
        method: "POST",
        headers: { "Content-Type": "application/cbor", Accept: "application/cbor" },
        body: dagCborEncode({
          keys: requests.map(({ key }) => key),
          maxValueBytes: maxBytes,
        }).slice(),
        signal: AbortSignal.timeout(SMALL_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) {
        // An older bucket server has no /values route but still serves GETs.
        void response.body?.cancel().catch(() => {});
        this.unsupportedBatchEndpoints.add(endpoint);
        return getIndividually();
      }
      if (!response.ok) throw new Error(new TextDecoder().decode(await this.readBytes(response, 32 * 1024)));
      // Allow 32 KiB for CBOR framing and ETags in addition to the requested
      // values. Bound decoded bytes even if a server ignores maxValueBytes.
      const decoded = dagCborDecode(await this.readBytes(response, requests.length * maxBytes + 32 * 1024));
      if (
        !decoded || typeof decoded !== "object" ||
        !("results" in decoded) || !Array.isArray(decoded.results) ||
        decoded.results.length !== requests.length
      ) throw new Error("Invalid storage batch response");

      decoded.results.forEach((result: unknown, index: number) => {
        const { resolve, reject } = requests[index];
        if (!result || typeof result !== "object" || !("status" in result)) {
          reject(new Error("Invalid storage batch result"));
        } else if (
          result.status === 200 && "value" in result &&
          result.value instanceof Uint8Array &&
          result.value.byteLength <= maxBytes
        ) {
          if (result.value.byteLength > requests[index].maxBytes)
            reject(new GraffitiErrorTooLarge("Value exceeds maximum byte limit"));
          else resolve(result.value);
        } else if (result.status === 404) {
          reject(new GraffitiErrorNotFound("Value not found"));
        } else if (result.status === 413) {
          reject(new GraffitiErrorTooLarge("Value exceeds maximum byte limit"));
        } else {
          reject(new Error("Invalid storage batch result"));
        }
      });
    } catch (error) {
      // A failure of the batch itself says nothing about an individual key.
      const failure = error instanceof GraffitiErrorTooLarge
        ? new Error("Storage batch response too large", { cause: error })
        : error;
      requests.forEach(({ reject }) => reject(failure));
    }
  }

  private async getOne(
    storageBucketEndpoint: string,
    key: string,
    { maxBytes, refresh = true }: StorageReadOptions,
  ): Promise<Uint8Array> {
    const url = valueUrl(storageBucketEndpoint, key);
    const response = await fetch(url, {
      // On older servers an existence check falls back to GET. Don't
      // replace previously cached bytes that may be needed for a tombstone.
      cache: !refresh ? "default" : maxBytes === 0 ? "no-store" : "no-cache",
      // Small reads have the same deadline whether batched or sent alone.
      signal: maxBytes !== undefined && batchWidth(maxBytes) >= 2
        ? AbortSignal.timeout(SMALL_REQUEST_TIMEOUT_MS) : undefined,
    });
    if (!response.ok) {
      // Public reads use neither a token nor a cursor. Only a missing value
      // means this key is absent. A missing route or bucket is a read failure.
      // Bound error bodies just as we do for batch requests. An oversized
      // error says nothing about the stored value or whether it exists.
      const body = await this.readBytes(response, 32 * 1024).catch(() => undefined);
      const message = new TextDecoder().decode(body);
      if (response.status === 404 && message === "Value not found")
        throw new GraffitiErrorNotFound(message);
      if (response.status === 413 && maxBytes !== 0)
        throw new GraffitiErrorTooLarge(message || response.statusText);
      throw new Error(message || response.statusText);
    }
    return this.readBytes(response, maxBytes);
  }

  private async readBytes(response: Response, maxBytes?: number): Promise<Uint8Array> {
    // Stream the body so that we can enforce maxBytes and halt the stream
    // if a malicious server gives us more than we are asking for.
    // The stream is only internal: callers just get one byte array
    // once the full read completes.
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Failed to read value from storage bucket");
    }

    // Allocate an array to store the chunks and count the
    // total number of bytes
    const chunks: Uint8Array[] = [];
    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;
        if (!value || value.length === 0) continue;

        total += value.length;
        if (maxBytes !== undefined && total > maxBytes) {
          const error = new GraffitiErrorTooLarge("Value exceeds maximum byte limit");
          // Start cancellation without delaying or replacing the size error.
          void reader.cancel(error).catch(() => {});
          throw error;
        }

        // Copy because some implementations reuse the underlying buffer
        chunks.push(value.slice());
      }
    } finally {
      reader.releaseLock();
    }

    // Concatenate chunks into one Uint8Array
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  async *export(
    storageBucketEndpoint: string,
    authorizationToken: string,
  ): AsyncGenerator<{ key: string }> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
    const url = `${storageBucketEndpoint}/export`;

    let cursor: string | undefined = undefined;
    while (true) {
      const response = await fetchWithErrorHandling(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authorizationToken}`,
            "Content-Type": "application/cbor",
          },
          body: new Uint8Array(dagCborEncode(cursor ? { cursor } : {})),
        },
      );

      const blob = await response.blob();
      const cbor = dagCborDecode(await blob.arrayBuffer());
      const data = ExportSchema.parse(cbor);

      for (const key of data.keys) {
        yield { key };
      }

      if (data.cursor) {
        cursor = data.cursor;
      } else {
        break;
      }
    }
  }
}

const ExportSchema = object({
  keys: array(string()),
  cursor: optional(nullable(string())),
});
