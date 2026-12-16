import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { PinQueue } from "./pins.js";
import type { Inboxes as InboxService } from "../../index.js";
import { Inboxes as CloudflareInboxes } from "./custom-cloudflare/index.js";
import { InboxHistory } from "./history/index.js";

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

  constructor(private readonly provider: InboxService = new CloudflareInboxes()) {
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

  query(...args: Parameters<InboxService["query"]>) {
    const [endpoint, , options] = args;
    if (options?.token) this.pins(endpoint, options.token).resume(options.token);
    return this.history.query(...args);
  }

  export(...args: Parameters<InboxService["export"]>) {
    const [endpoint, token] = args;
    this.pins(endpoint, token).resume(token);
    return this.provider.export(...args);
  }

  pin(endpoint: string, id: string, token: string) {
    return this.pins(endpoint, token).request("pin", id, token);
  }

  unpin(endpoint: string, id: string, token: string) {
    return this.pins(endpoint, token).request("unpin", id, token);
  }
}
