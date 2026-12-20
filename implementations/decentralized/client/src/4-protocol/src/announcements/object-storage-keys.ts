import { createCache } from "../../../0-shared/cache.js";
import type { StorageReference } from "../../../3-encodings/index.js";
import { discoveryCacheName } from "./cache-version.js";

/** The locations where we verified each object in its author's bucket. */
export class ObjectStorageKeys {
  private readonly objects = createCache<{
    revision: number;
    storageReferences?: StorageReference[];
  }>(discoveryCacheName("object-storage-keys"));

  /**
   * Look up a URL's verified storage keys, most recently added first.
   * An empty list means we removed the last verified key. An absent
   * list means we have no history for this URL.
   */
  async lookup(url: string) {
    const objects = await this.objects;
    const entry = await objects.get(url);
    return {
      url,
      revision: entry?.revision ?? 0,
      storageReferences: entry?.storageReferences,
    };
  }

  /**
   * Add a verified key. Return false if a deletion during the bucket
   * read means we need to verify the key again.
   */
  async remember(
    { url, revision }: { url: string; revision: number },
    reference: StorageReference,
  ): Promise<boolean> {
    const objects = await this.objects;
    return objects.lock(
      async () => {
        const current = await this.lookup(url);
        const keys = current.storageReferences ?? [];
        // A resend of an older announcement must not displace a newer key.
        if (keys.some(({ key }) => key === reference.key)) return true;
        if (current.revision !== revision) return false;
        await objects.set(url, { revision, storageReferences: [reference, ...keys] });
        return true;
      },
      "exclusive",
      url,
    );
  }

  /** Forget these keys. Return true if the object has lost all verified keys. */
  async retire(url: string, keys: string | ReadonlySet<string>): Promise<boolean> {
    const removed = typeof keys === "string" ? new Set([keys]) : keys;
    const objects = await this.objects;
    return objects.lock(
      async () => {
        const current = await this.lookup(url);
        // Even a rollback before the first verification invalidates in-flight reads.
        const revision = current.revision + 1;
        const remaining = current.storageReferences?.filter(
          ({ key }) => !removed.has(key),
        );
        await objects.set(
          url,
          remaining ? { revision, storageReferences: remaining } : { revision },
        );
        return remaining?.length === 0;
      },
      "exclusive",
      url,
    );
  }
}
