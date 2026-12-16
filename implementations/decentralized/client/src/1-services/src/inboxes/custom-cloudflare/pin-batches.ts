import { GraffitiErrorNotFound, GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { encode } from "@ipld/dag-cbor";
import { fetchWithErrorHandling, verifyHTTPSEndpoint } from "../../common/custom-cloudflare/http.js";

const MAX_IDS = 100;
const MAX_BODY_BYTES = 32 * 1024;
// A single-ID request has a one-byte array header. Reserve one more byte
// when collecting a batch because CBOR expands that header at 24 IDs.
const ENVELOPE_BYTES = encode({ ids: [] }).byteLength;

type Operation = "pin" | "unpin";
type Request = { resolve: () => void; reject: (reason: unknown) => void };
type Batch = {
  requests: Map<string, Request>;
  bytes: number;
  timer?: ReturnType<typeof setTimeout>;
};

export class PinBatches {
  private readonly batches = new Map<string, Batch>();
  private readonly last = new Map<string, { operation: Operation; promise: Promise<void> }>();

  constructor(private readonly timeoutMs: number) {}

  async update(operation: Operation, endpoint: string, id: string, token: string): Promise<void> {
    verifyHTTPSEndpoint(endpoint);
    if (typeof id !== "string" || !id) throw new TypeError("An inbox message ID is required");

    // Share repeated requests, but keep pin → unpin → pin in order even if
    // the first request has already left. Other messages can proceed freely.
    const key = JSON.stringify([endpoint, token, id]);
    const previous = this.last.get(key);
    if (previous?.operation === operation) return previous.promise;
    const start = () => this.enqueue(operation, endpoint, id, token);
    const promise = previous ? previous.promise.then(start, start) : start();
    this.last.set(key, { operation, promise });
    try {
      await promise;
    } finally {
      if (this.last.get(key)?.promise === promise) this.last.delete(key);
    }
  }

  private enqueue(operation: Operation, endpoint: string, id: string, token: string) {
    const key = JSON.stringify([endpoint, token, operation]);
    const bytes = encode(id).byteLength;
    if (bytes + ENVELOPE_BYTES > MAX_BODY_BYTES)
      throw new GraffitiErrorTooLarge("Inbox message ID is too large");
    let batch = this.batches.get(key);
    if (batch && batch.bytes + bytes > MAX_BODY_BYTES) {
      void this.flush(key, batch, operation, endpoint, token);
      batch = undefined;
    }
    if (!batch) {
      batch = { requests: new Map(), bytes: ENVELOPE_BYTES + 1 };
      this.batches.set(key, batch);
    }
    const pending = new Promise<void>((resolve, reject) => {
      batch.requests.set(id, { resolve, reject });
    });
    batch.bytes += bytes;
    if (batch.requests.size === MAX_IDS || batch.bytes >= MAX_BODY_BYTES) {
      void this.flush(key, batch, operation, endpoint, token);
    } else if (batch.timer === undefined) {
      // Match bucket batching. Chromium throttles positive delays in hidden
      // cross-origin iframes, even for a collection window of just 2 ms.
      batch.timer = setTimeout(() => this.flush(key, batch, operation, endpoint, token), 0);
    }
    return pending;
  }

  private async flush(key: string, batch: Batch, operation: Operation, endpoint: string, token: string) {
    if (batch.timer !== undefined) clearTimeout(batch.timer);
    this.batches.delete(key);
    const { requests } = batch;

    // The worker pins a whole batch or none of it. Split only on a missing
    // message so one expired ID cannot prevent its neighbors being pinned.
    const send = async (ids: string[]): Promise<void> => {
      try {
        const response = await fetchWithErrorHandling(`${endpoint}/${operation}`, {
          method: "POST",
          headers: { "Content-Type": "application/cbor", Authorization: `Bearer ${token}` },
          body: encode({ ids }).slice(),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.status !== 204) throw new Error("Unexpected inbox pin response");
        for (const id of ids) requests.get(id)!.resolve();
      } catch (error) {
        if (!(error instanceof GraffitiErrorNotFound)) throw error;
        // A missing route is a service failure, not an expired message.
        if (operation !== "pin" || error.message !== "Message not found")
          throw new Error("Inbox pin endpoint not found", { cause: error });
        if (ids.length === 1) {
          requests.get(ids[0])!.reject(error);
          return;
        }
        const middle = Math.floor(ids.length / 2);
        await send(ids.slice(0, middle));
        await send(ids.slice(middle));
      }
    };

    try {
      await send([...requests.keys()]);
    } catch (error) {
      // Already settled IDs keep their result. Retry only outstanding pins.
      for (const request of requests.values()) request.reject(error);
    }
  }
}
