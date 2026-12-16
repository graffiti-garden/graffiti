import { GraffitiErrorCursorExpired } from "@graffiti-garden/api";
import { cacheBatch, createCache } from "../../../../0-shared/cache.js";
import { equalBytes } from "../../../../0-shared/equal-bytes.js";
import { InvalidAnnouncement } from "../verification.js";
import { discoveryCacheName } from "../cache-version.js";

export type Message = {
  scope: string | null;
  inbox: string;
  id: string;
  // Keep this copy's disclosures and proofs even if the inbox evicts its history.
  payload: Uint8Array;
  storageKey: string;
};

export type Receipt = Message & {
  status: "pending" | "verified" | "invalid" | "deleted";
  // Retain proof of validation when the storage key is later deleted.
  verified?: true;
};

export type MessageId = Pick<Message, "scope" | "inbox" | "id">;

// Message IDs are local to an inbox and verification depends on the reader.
function receiptKey({ scope, inbox, id }: MessageId) {
  return JSON.stringify([scope, inbox, id]);
}

// Keep the current storage key and the first receipt together. Other
// copies get their own addresses and a paged list of names for enumeration.
const PAGE_SIZE = 32;
type Index = {
  // Undefined until verified. Null means the last known key was missing.
  storageKey?: string | null;
  first?: [string, Receipt];
  more?: { version: string; last: number };
};

/** Keep one verification receipt per reader and inbox message. */
export function createReceiptStore() {
  const stores = Promise.all([
    createCache<Index>(discoveryCacheName("verification-state")),
    createCache<Receipt>(discoveryCacheName("verification-copies")),
    createCache<string[]>(discoveryCacheName("verification-pages")),
  ]);

  async function open(url: string) {
    const [objects, copies, pages] = await stores;
    const index: Index = (await objects.get(url)) ?? {};
    let changed = false;

    async function get(message: MessageId | Message) {
      const name = receiptKey(message);
      let receipt: Receipt | undefined;
      if (index.first?.[0] === name) receipt = index.first[1];
      else if (index.more) receipt = await copies.get(`${index.more.version}/${name}`);
      if (
        receipt &&
        "payload" in message &&
        !equalBytes(receipt.payload, message.payload)
      )
        throw new InvalidAnnouncement("Inbox changed an existing announcement");
      return receipt;
    }

    async function save() {
      if (changed) await objects.set(url, index);
      changed = false;
    }

    // A missing page makes the index incomplete. Drop it so the next
    // scan can rebuild from announcements and fresh bucket reads.
    async function page(version: string, number: number) {
      const names = await pages.get(`${version}/${number}`);
      if (names) return names;
      await objects.delete(url);
      throw new GraffitiErrorCursorExpired("Missing verification index");
    }

    async function set(value: Receipt) {
      const name = receiptKey(value);
      if (!index.first || index.first[0] === name) {
        index.first = [name, value];
        changed = true;
        return;
      }
      if (!index.more) {
        index.more = { version: crypto.randomUUID(), last: -1 };
      }
      const more = index.more;
      const key = `${more.version}/${name}`;
      if (!(await copies.has(key))) {
        let names = more.last < 0 ? [] : await page(more.version, more.last);
        if (more.last < 0 || names.length === PAGE_SIZE) {
          more.last++;
          names = [];
          changed = true;
        }
        // Persist the name first. An interrupted write can leave a name
        // with no receipt, but never a verified key invisible to deletion.
        if (!names.includes(name))
          await pages.set(`${more.version}/${more.last}`, [...names, name]);
        await save();
      }
      await copies.set(key, value);
    }

    async function all(scope: string | null) {
      const first = index.first?.[1];
      const entries = first?.scope === scope ? [first] : [];
      let missing = false;
      const { more } = index;
      if (more) {
        // If an evicted receipt was restored on a later page, read it once.
        const names = new Set<string>();
        for (let i = 0; i <= more.last; i++) {
          const block = await pages.get(`${more.version}/${i}`);
          if (!block) {
            // A URL lookup can refill a missing index from the inbox. A
            // continuation that needed its old keys will expire on this miss.
            await objects.lock(
              async () => {
                const latest = await objects.get(url);
                if (latest?.more?.version === more.version) await objects.delete(url);
              },
              "exclusive",
              url,
            );
            return { entries: [], missing: true };
          }
          // The first field of a receipt key identifies its reader. Avoid
          // opening other readers' copies or expiring this cursor for them.
          for (const name of block) {
            if (JSON.parse(name)[0] === scope) names.add(name);
          }
        }
        const values = await cacheBatch([...names], (name) =>
          copies.get(`${more.version}/${name}`),
        );
        for (const value of values) {
          if (value === undefined) missing = true;
          else entries.push(value);
        }
      }
      return { entries, missing };
    }

    return {
      get,
      set,
      all,
      save,
      get storageKey() {
        return index.storageKey;
      },
      set storageKey(key: string | null | undefined) {
        if (index.storageKey === key) return;
        if (key === undefined) delete index.storageKey;
        else index.storageKey = key;
        changed = true;
      },
    };
  }

  async function update<R>(
    url: string,
    work: (entries: Awaited<ReturnType<typeof open>>) => Promise<R>,
  ) {
    const [objects] = await stores;
    return objects.lock(
      async () => {
        const entries = await open(url);
        const result = await work(entries);
        await entries.save();
        return result;
      },
      "exclusive",
      url,
    );
  }
  return { open, update };
}
