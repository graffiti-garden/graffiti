import { GraffitiErrorTooLarge } from "@graffiti-garden/api";
import type { StorageReadOptions } from "../../index.js";
import { createCache } from "../../../0-shared/cache.js";

/**
 * Retain each completed download by key, independently of its transport.
 * Fresh reads and presence checks always consult the service. A 404 or
 * deletion does not erase the last bytes a caller may still want to read.
 */
export class BucketDownloads {
  constructor(private readonly maxCachedBytes: number) {}

  private readonly values = createCache<Uint8Array>("graffiti-v1-bucket-bytes", {
    encode: (bytes) => bytes,
    decode: (bytes) => new Uint8Array(bytes),
  });

  async forget(url: string) {
    await (await this.values).delete(url).catch(() => {});
  }

  async read(
    url: string,
    { maxBytes, cache }: StorageReadOptions,
    fetchBytes: () => Promise<Uint8Array>,
    isCurrent: () => boolean = () => true,
  ) {
    if (cache === "default" && maxBytes !== 0) {
      const previous = await (await this.values).get(url).catch(() => undefined);
      if (previous) {
        if (maxBytes !== undefined && previous.length > maxBytes)
          throw new GraffitiErrorTooLarge("Value exceeds maximum byte limit");
        return previous;
      }
    }

    const bytes = await fetchBytes();
    if (maxBytes !== 0 && isCurrent()) {
      // Cache failure cannot turn a successful download into a failed read.
      if (bytes.byteLength <= this.maxCachedBytes)
        await (await this.values).set(url, bytes).catch(() => {});
      else await this.forget(url);
    }
    return bytes;
  }
}
