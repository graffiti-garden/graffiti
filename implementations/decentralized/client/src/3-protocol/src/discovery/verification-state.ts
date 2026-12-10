import { graffitiToCBOR, byteArraysToBlobs } from "@graffiti-garden/api/utilities";
import { decode } from "@ipld/dag-cbor";
import { createCache } from "./cache.js";

export type MessageState = {
  scope: string | null;
  inbox: string;
  id: string;
  digest: string;
  storageKey: string;
  status: "pending" | "verified" | "invalid" | "deleted";
  // Retain proof of validation when the storage key is later deleted.
  verified?: true;
};

// Only Graffiti assigns reader-scoped verification and deletion state.
export class VerificationState {
  private store = createCache<MessageState[]>("verification-state");

  // Only cryptographically verified storage values are saved. Names and tickets
  // remain in the per-announcement reference, so a cached read retains its mask.
  private values = createCache<Record<string, unknown>>("verified-values", {
    encode: graffitiToCBOR,
    decode: bytes => byteArraysToBlobs(decode(bytes)),
  });

  async getValue(url: string, scope: string | null) {
    return (await this.values).get(JSON.stringify([scope, url]));
  }

  async setValue(url: string, scope: string | null, value: Record<string, unknown>) {
    await (await this.values).set(JSON.stringify([scope, url]), value);
  }

  async read(url: string): Promise<MessageState[]> {
    return (await (await this.store).get(url)) ?? [];
  }

  private async update<T>(url: string, change: (messages: MessageState[]) => T): Promise<T> {
    const store = await this.store;
    return store.lock(async () => {
      const messages = (await store.get(url)) ?? [];
      const result = change(messages);
      await store.set(url, messages);
      return result;
    });
  }

  async remember(url: string, entry: MessageState): Promise<MessageState["status"]> {
    return this.update(url, (messages) => {
      const previous = messages.find(m =>
        m.scope === entry.scope && m.inbox === entry.inbox && m.id === entry.id);
      if (previous && previous.digest !== entry.digest) {
        throw new Error("Inbox changed an existing announcement");
      }
      // A late read must not revive a key already observed missing. Other
      // storage keys for the same object remain independent (e.g. rotation).
      if (entry.status === "deleted") this.deleteKey(messages, entry.storageKey);
      const deleted = messages.some(m => m.storageKey === entry.storageKey && m.status === "deleted");
      const status = deleted ? "deleted"
        : previous && previous.status !== "pending" ? previous.status : entry.status;
      const next = previous ?? { ...entry, status };
      next.status = status;
      if (entry.status === "verified") next.verified = true;
      if (!previous) messages.push(next);
      return status;
    });
  }

  async deleted(url: string, storageKey: string): Promise<void> {
    await this.update(url, messages => this.deleteKey(messages, storageKey));
  }

  private deleteKey(messages: MessageState[], storageKey: string): void {
    for (const message of messages) {
      if (message.storageKey === storageKey) message.status = "deleted";
    }
  }
}
