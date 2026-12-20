import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { PinQueue } from "./pins.js";
import type { Inboxes as InboxService } from "../../index.js";
import { Inboxes as CloudflareInboxes } from "./custom-cloudflare/index.js";
import { InboxHistory } from "./history/index.js";

// A provider can supply direct lookups. Otherwise history alone serves them.
type Provider = Omit<InboxService, "getMessage"> &
  Partial<Pick<InboxService, "getMessage">>;

/**
 * Providers share query history and background pin delivery. The transport
 * handles remote requests and reports their outcomes to this service.
 */
export class Inboxes implements InboxService {
  private readonly history: InboxHistory;
  private readonly queues = new Map<string, PinQueue>();

  // Tokens are opaque. Only the same grant can resume its pending work.
  private pins(endpoint: string, token: string) {
    const scope = bytesToHex(sha256(utf8ToBytes(JSON.stringify([endpoint, token]))));
    let queue = this.queues.get(scope);
    if (!queue) {
      queue = new PinQueue(scope, endpoint, this.provider);
      this.queues.set(scope, queue);
    }
    return queue;
  }

  constructor(private readonly provider: Provider = new CloudflareInboxes()) {
    this.history = new InboxHistory(provider);
  }

  getAuthorizationEndpoint(
    ...args: Parameters<InboxService["getAuthorizationEndpoint"]>
  ) {
    return this.provider.getAuthorizationEndpoint(...args);
  }

  send(...args: Parameters<InboxService["send"]>) {
    return this.provider.send(...args);
  }

  // After a reload, the next authenticated read supplies the grant needed
  // to finish any pin or unpin requests left in this inbox's queue.
  private resumePins(endpoint: string, token?: string) {
    if (token) this.pins(endpoint, token).resume(token);
  }

  query(...args: Parameters<InboxService["query"]>) {
    const [endpoint, , options] = args;
    this.resumePins(endpoint, options?.token);
    return this.history.query(...args);
  }

  async getMessage(...args: Parameters<InboxService["getMessage"]>) {
    const [endpoint, messageId, options] = args;
    this.resumePins(endpoint, options?.token);
    const saved = await this.history.getMessage(...args);
    if (saved) return saved;
    const message = await this.provider.getMessage?.(...args);
    if (message && message.messageId !== messageId)
      throw new Error("The inbox returned a different message ID");
    return message;
  }

  export(...args: Parameters<InboxService["export"]>) {
    const [endpoint, token] = args;
    this.resumePins(endpoint, token);
    return this.provider.export(...args);
  }

  // The queue retries remote failures. Even a failure to queue the request
  // shouldn't fail a post, read or deletion.
  private async requestPinChange(
    operation: "pin" | "unpin",
    endpoint: string,
    id: string,
    token: string,
  ) {
    try {
      await this.pins(endpoint, token).request(operation, id, token);
    } catch (error) {
      console.warn(`Could not queue inbox ${operation}`, error);
    }
  }

  pin(endpoint: string, id: string, token: string) {
    return this.requestPinChange("pin", endpoint, id, token);
  }

  unpin(endpoint: string, id: string, token: string) {
    return this.requestPinChange("unpin", endpoint, id, token);
  }
}
