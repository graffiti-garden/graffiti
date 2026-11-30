import {
  fetchWithErrorHandling,
  ownerAuthorization,
  ServiceConflict,
  getAuthorizationEndpoint,
} from "./utilities";
import { string, array, object, optional, nullable } from "zod/mini";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { base64url } from "jose";
import { BUCKET_OVERHEAD, bucketEndpoint, bucketItem, openBucketValue, sealBucketValue, unwrapItemKey, wrapItemKey } from "./bucket-crypto";
import { ownerCredentials } from "./owner-authorization";

// All batch-capable bucket servers accept these transport limits.
const BATCH_KEYS = 32; // total number of keys in a batch request
const BATCH_TOTAL_VALUE_BYTES = 1024 * 1024 + BATCH_KEYS * BUCKET_OVERHEAD; // ciphertext response limit
const VALIDATION_READ_TIMEOUT_MS = 30_000;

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
  return Math.min(BATCH_KEYS, Math.floor(BATCH_TOTAL_VALUE_BYTES / maxBytes));
}

type PendingGet = {
  key: string;
  resolve: (value: Uint8Array) => void;
  reject: (reason: unknown) => void;
};
type BatchQueue = { requests: PendingGet[]; timer?: ReturnType<typeof setTimeout> };

export class StorageBuckets {
  getAuthorizationEndpoint = (endpoint: string) => getAuthorizationEndpoint(bucketEndpoint(endpoint));
  private readonly queues = new Map<string, Map<number, BatchQueue>>();
  private readonly unsupportedBatchEndpoints = new Set<string>();

  async put(
    storageBucketEndpoint: string,
    key: string,
    value: Uint8Array,
    authorizationToken: string,
  ): Promise<void> {
    storageBucketEndpoint = bucketEndpoint(storageBucketEndpoint);
    const item = await bucketItem(storageBucketEndpoint, key);
    const { publicBytes } = ownerAuthorization(authorizationToken);
    const wrapped = await wrapItemKey(key, item.locator, publicBytes);
    const owner = base64url.encode(new Uint8Array(await crypto.subtle.digest(
      "SHA-256", dagCborEncode(["graffiti-bucket-owner-v1", storageBucketEndpoint, publicBytes]).slice(),
    )));
    const url = `${storageBucketEndpoint}/v1/value/${item.locator}`;

    try {
      await fetchWithErrorHandling(url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          Authorization: `Bearer ${authorizationToken}`,
          "Graffiti-Bucket-Owner": owner,
          "Graffiti-Bucket-Export-Key": wrapped,
        },
        body: await sealBucketValue(item, value),
        credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      });
    } catch (error) {
      if (error instanceof ServiceConflict) await ownerCredentials.requestRecoveryOnNextLogin(authorizationToken);
      throw error;
    }
  }

  async delete(
    storageBucketEndpoint: string,
    key: string,
    authorizationToken: string,
  ): Promise<void> {
    storageBucketEndpoint = bucketEndpoint(storageBucketEndpoint);
    const { locator } = await bucketItem(storageBucketEndpoint, key);
    const url = `${storageBucketEndpoint}/v1/value/${locator}`;

    await fetchWithErrorHandling(url, {
      method: "DELETE", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: {
        Authorization: `Bearer ${authorizationToken}`,
      },
    });
  }

  async get(
    storageBucketEndpoint: string, key: string, options: StorageReadOptions = {},
  ): Promise<Uint8Array> {
    storageBucketEndpoint = bucketEndpoint(storageBucketEndpoint);
    const item = await bucketItem(storageBucketEndpoint, key);
    const wire = await this.getWire(storageBucketEndpoint, item.locator, {
      ...options, maxBytes: options.maxBytes === undefined ? undefined : options.maxBytes + BUCKET_OVERHEAD,
    });
    return openBucketValue(item, wire);
  }

  private async getWire(
    storageBucketEndpoint: string,
    key: string,
    { maxBytes, cache }: StorageReadOptions = {},
  ): Promise<Uint8Array> {
    // Direct reads use individual GETs so the native HTTP cache owns the bytes.
    // Verification remains fresh and can still share a batched storage request.
    if (cache !== undefined) return this.getOne(storageBucketEndpoint, key, { maxBytes, cache });
    if (
      maxBytes !== undefined &&
      Number.isSafeInteger(maxBytes) &&
      maxBytes > 0 &&
      batchWidth(maxBytes) >= 2 &&
      !this.unsupportedBatchEndpoints.has(storageBucketEndpoint)
    ) {
      return new Promise<Uint8Array>((resolve, reject) => {
        let queuesByMaxBytes = this.queues.get(storageBucketEndpoint);
        if (!queuesByMaxBytes) {
          queuesByMaxBytes = new Map();
          this.queues.set(storageBucketEndpoint, queuesByMaxBytes);
        }
        let queue = queuesByMaxBytes.get(maxBytes);
        if (!queue) {
          queue = { requests: [] };
          queuesByMaxBytes.set(maxBytes, queue);
        }
        queue.requests.push({ key, resolve, reject });
        if (queue.requests.length === batchWidth(maxBytes)) {
          this.flush(storageBucketEndpoint, maxBytes, queue);
        } else if (queue.timer === undefined) {
          queue.timer = setTimeout(
            () => this.flush(storageBucketEndpoint, maxBytes, queue),
            BATCH_WAIT_MS,
          );
        }
      });
    }
    return this.getOne(storageBucketEndpoint, key, { maxBytes });
  }

  private flush(endpoint: string, maxBytes: number, queue: BatchQueue) {
    if (queue.timer !== undefined) clearTimeout(queue.timer);
    const requests = queue.requests;
    const queuesByMaxBytes = this.queues.get(endpoint)!;
    queuesByMaxBytes.delete(maxBytes);
    if (queuesByMaxBytes.size === 0) this.queues.delete(endpoint);
    if (requests.length === 1 || this.unsupportedBatchEndpoints.has(endpoint)) {
      requests.forEach(({ key, resolve, reject }) => {
        void this.getOne(endpoint, key, { maxBytes }).then(resolve, reject);
      });
    } else {
      void this.getBatch(endpoint, maxBytes, requests);
    }
  }

  private async getBatch(endpoint: string, maxBytes: number, requests: PendingGet[]) {
    try {
      const response = await fetch(`${endpoint}/v1/values`, {
        method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        headers: { "Content-Type": "application/cbor", Accept: "application/cbor" },
        body: dagCborEncode({
          keys: requests.map(({ key }) => key),
          maxValueBytes: maxBytes,
        }).slice(),
        signal: AbortSignal.timeout(VALIDATION_READ_TIMEOUT_MS),
      });
      if (response.status === 404) {
        // An older bucket server has no /values route but still serves GETs.
        void response.body?.cancel().catch(() => {});
        this.unsupportedBatchEndpoints.add(endpoint);
        await Promise.all(requests.map(async ({ key, resolve, reject }) => {
          try {
            resolve(await this.getOne(endpoint, key, { maxBytes }));
          } catch (error) {
            reject(error);
          }
        }));
        return;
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
          resolve(result.value);
        } else if (result.status === 404) {
          reject(new GraffitiErrorNotFound("Value not found"));
        } else if (result.status === 413) {
          reject(new GraffitiErrorTooLarge("Value exceeds maximum byte limit"));
        } else {
          reject(new Error("Invalid storage batch result"));
        }
      });
    } catch (error) {
      requests.forEach(({ reject }) => reject(error));
    }
  }

  private async getOne(
    storageBucketEndpoint: string,
    key: string,
    { maxBytes, cache }: StorageReadOptions = {},
  ): Promise<Uint8Array> {
    const url = `${storageBucketEndpoint}/v1/value/${encodeURIComponent(key)}`;
    const response = await fetchWithErrorHandling(url, {
      cache: cache ?? "no-cache", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      // Small protocol validation reads have a deadline covering headers and
      // body. Explicit media/cache reads and large downloads retain their policy.
      signal: cache === undefined && maxBytes !== undefined &&
        Number.isSafeInteger(maxBytes) && maxBytes > 0 && batchWidth(maxBytes) >= 2
        ? AbortSignal.timeout(VALIDATION_READ_TIMEOUT_MS) : undefined,
    });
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
    storageBucketEndpoint = bucketEndpoint(storageBucketEndpoint);
    const url = `${storageBucketEndpoint}/v1/export`;
    const privateKey = await ownerCredentials.privateKey(authorizationToken);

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
          credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        },
      );

      const cbor = dagCborDecode(await this.readBytes(response, 512 * 1024));
      const data = ExportSchema.parse(cbor);

      for (const { locator, wrapped } of data.keys) {
        yield { key: await unwrapItemKey(storageBucketEndpoint, locator, wrapped, privateKey) };
      }

      if (data.cursor) {
        if (cursor === data.cursor) throw new Error("Repeated bucket export cursor");
        cursor = data.cursor;
      } else {
        break;
      }
    }
  }
}

const ExportSchema = object({
  keys: array(object({ locator: string(), wrapped: string() })),
  cursor: optional(nullable(string())),
});

type StorageReadOptions = {
  maxBytes?: number;
  cache?: "default" | "no-cache";
};
