import { createCache } from "../../../0-shared/cache.js";
import { discoveryCacheName } from "./cache-version.js";

// Only this module needs to compare revisions.
const revisionAtLookup = Symbol("revision");

interface Lookup {
  readonly url: string;
  readonly keys?: readonly string[];
  readonly [revisionAtLookup]: number;
}

/** The keys under which we found each object in its author's bucket. */
export class ObjectStorageKeys {
  private readonly objects = createCache<{
    keys?: string[];
    revision: number;
  }>(discoveryCacheName("object-storage-keys"));

  /**
   * Look up the verified keys for this URL, most recently added first.
   * An empty list means we removed the last verified key. An absent
   * list means we never verified one.
   */
  async lookup(url: string): Promise<Lookup> {
    const objects = await this.objects;
    const entry = await objects.get(url);
    return { url, keys: entry?.keys, [revisionAtLookup]: entry?.revision ?? 0 };
  }

  /**
   * Remember a key verified since the supplied lookup. Return false if
   * a concurrent deletion may have removed the key during verification.
   */
  async remember(before: Lookup, key: string): Promise<boolean> {
    const objects = await this.objects;
    const { url } = before;
    return objects.lock(
      async () => {
        const { keys = [], revision = 0 } = (await objects.get(url)) ?? {};
        // A resend of an older announcement must not displace a newer key.
        if (keys.includes(key)) return true;
        if (before[revisionAtLookup] !== revision) return false;

        await objects.set(url, { keys: [key, ...keys], revision });
        return true;
      },
      "exclusive",
      url,
    );
  }

  /**
   * Forget these keys. Return true if the object has lost all verified keys,
   * even if another read already removed the last one.
   */
  async forget(url: string, keys: string | ReadonlySet<string>): Promise<boolean> {
    const removed = typeof keys === "string" ? new Set([keys]) : keys;
    // With nothing to forget, just look up the current keys. Changing the
    // revision would make concurrent verifications start over.
    if (removed.size === 0) return (await this.lookup(url)).keys?.length === 0;

    const objects = await this.objects;
    return objects.lock(
      async () => {
        const current = await objects.get(url);
        const remaining = current?.keys?.filter((key) => !removed.has(key));
        // Even a rollback before the first verification invalidates in-flight reads.
        const revision = (current?.revision ?? 0) + 1;
        await objects.set(
          url,
          remaining ? { keys: remaining, revision } : { revision },
        );
        return remaining?.length === 0;
      },
      "exclusive",
      url,
    );
  }
}
