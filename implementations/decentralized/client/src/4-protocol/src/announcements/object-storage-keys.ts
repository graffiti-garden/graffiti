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

        const missing = before.keys?.filter((other) => !keys.includes(other)) ?? [];
        if (missing.includes(key)) return false;

        // Each removal advances the revision once. If the missing
        // keys don't account for every change, this key may have come and
        // gone while we were reading it. Check the bucket again.
        if (revision - before[revisionAtLookup] !== missing.length) return false;

        await objects.set(url, { keys: [key, ...keys], revision });
        return true;
      },
      "exclusive",
      url,
    );
  }

  /**
   * Forget one key. When we see a 404, pass the original lookup so
   * multiple readers can report the same removal without counting it twice.
   * When we delete the key ourselves, pass the URL. We may be rolling
   * back an upload that no reader has verified yet.
   */
  async forget(before: Lookup | string, key: string): Promise<void> {
    const objects = await this.objects;
    const url = typeof before === "string" ? before : before.url;
    await objects.lock(
      async () => {
        const current = await objects.get(url);
        if (typeof before !== "string" && !current?.keys?.includes(key)) return;
        const remaining = current?.keys?.filter((other) => other !== key);
        const revision = (current?.revision ?? 0) + 1;
        await objects.set(
          url,
          remaining ? { keys: remaining, revision } : { revision },
        );
      },
      "exclusive",
      url,
    );
  }
}
