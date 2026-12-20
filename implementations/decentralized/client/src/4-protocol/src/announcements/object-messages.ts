import { createCache } from "../../../0-shared/cache.js";
import { discoveryCacheName } from "./cache-version.js";

/** The inbox message that supplied this reader's original view of an object. */
export type ObjectMessage = {
  reader: string | null;
  endpoint: string;
  messageId: string;
};

/** Remember one verified message per reader and URL to reconstruct tombstones. */
export class ObjectMessages {
  // Keep all readers of a URL together. If this entry disappears while
  // the storage keys survive, we can detect the loss without a separate marker.
  private readonly messages = createCache<ObjectMessage[]>(
    discoveryCacheName("reader-announcements"),
  );

  async lookup(url: string) {
    return (await this.messages).get(url);
  }

  async remember(url: string, message: ObjectMessage) {
    const messages = await this.messages;
    await messages.lock(
      async () => {
        const saved = (await messages.get(url)) ?? [];
        // Anyone can resend a valid announcement. Don't let a short-lived
        // copy replace the original message.
        if (saved.some(({ reader }) => reader === message.reader)) return;
        await messages.set(url, [...saved, message]);
      },
      "exclusive",
      url,
    );
  }
}
