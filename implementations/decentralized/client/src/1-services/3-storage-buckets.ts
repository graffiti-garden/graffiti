import {
  fetchWithErrorHandling,
  getAuthorizationEndpoint,
  verifyHTTPSEndpoint,
} from "./utilities";
import { string, array, object, optional, nullable } from "zod/mini";
import { encode as dagCborEncode, decode as dagCborDecode } from "@ipld/dag-cbor";
import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";

// All batch-capable bucket servers accept these transport limits.
const BATCH_KEYS = 32; // total number of keys in a batch request
const BATCH_TOTAL_VALUE_BYTES = 1024 * 1024; // total response limit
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
  getAuthorizationEndpoint = getAuthorizationEndpoint;
  private readonly queues = new Map<string, Map<number, BatchQueue>>();
  private readonly unsupportedBatchEndpoints = new Set<string>();

  async put(
    storageBucketEndpoint: string,
    key: string,
    value: Uint8Array | Blob,
    authorizationToken: string,
  ): Promise<void> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
    const url = `${storageBucketEndpoint}/value/${encodeURIComponent(key)}`;

    await fetchWithErrorHandling(url, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        Authorization: `Bearer ${authorizationToken}`,
      },
      body: ArrayBuffer.isView(value) ? value.slice() : value,
    });
  }

  async delete(
    storageBucketEndpoint: string,
    key: string,
    authorizationToken: string,
  ): Promise<void> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
    const url = `${storageBucketEndpoint}/value/${encodeURIComponent(key)}`;

    await fetchWithErrorHandling(url, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${authorizationToken}`,
      },
    });
  }

  async get(
    storageBucketEndpoint: string,
    key: string,
    { maxBytes, cache }: StorageReadOptions = {},
  ): Promise<Uint8Array> {
    verifyHTTPSEndpoint(storageBucketEndpoint);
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
      const response = await fetch(`${endpoint}/values`, {
        method: "POST",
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
    const response = await this.fetchValue(storageBucketEndpoint, key, { maxBytes, cache });
    return this.readBytes(response, maxBytes);
  }

  async getBlob(endpoint: string, key: string, options: StorageReadOptions, type: string): Promise<Blob> {
    verifyHTTPSEndpoint(endpoint);
    const response = await this.fetchValue(endpoint, key, options);
    const parts: Blob[] = [];
    await this.readChunks(response, options.maxBytes, chunk => parts.push(new Blob([chunk])));
    return new Blob(parts, { type });
  }

  private fetchValue(storageBucketEndpoint: string, key: string, { maxBytes, cache }: StorageReadOptions) {
    const url = `${storageBucketEndpoint}/value/${encodeURIComponent(key)}`;
    return fetchWithErrorHandling(url, {
      cache: cache ?? "no-cache",
      // Small protocol validation reads have a deadline covering headers and
      // body. Explicit media/cache reads and large downloads retain their policy.
      signal: cache === undefined && maxBytes !== undefined &&
        Number.isSafeInteger(maxBytes) && maxBytes > 0 && batchWidth(maxBytes) >= 2
        ? AbortSignal.timeout(VALIDATION_READ_TIMEOUT_MS) : undefined,
    });
  }

  private async readBytes(response: Response, maxBytes?: number): Promise<Uint8Array> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    const total = await this.readChunks(response, maxBytes, chunk => {
      // Copy because some implementations reuse the underlying buffer.
      chunks.push(chunk.slice());
    });
    if (chunks.length === 1) return chunks[0];
    // Concatenate chunks into one Uint8Array.
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  private async readChunks(response: Response, maxBytes: number | undefined, accept: (chunk: Uint8Array<ArrayBuffer>) => void) {
    // Stream the body so that we can enforce maxBytes and halt the stream
    // if a malicious server gives us more than we are asking for.
    // Content-Length can be missing or describe the compressed body.
    // Callers receive a complete byte array or Blob once the read finishes.
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error("Failed to read value from storage bucket");
    }

    let total = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) break;
        if (!value || value.length === 0) continue;

        total += value.length;
        if (maxBytes !== undefined && total > maxBytes) {
          const error = new Error("Value exceeds maximum byte limit");
          // Start cancellation without delaying or replacing the size error.
          void reader.cancel(error).catch(() => {});
          throw error;
        }

        accept(value);
      }
    } finally {
      reader.releaseLock();
    }

    return total;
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

type StorageReadOptions = {
  maxBytes?: number;
  cache?: "default" | "no-cache";
};
