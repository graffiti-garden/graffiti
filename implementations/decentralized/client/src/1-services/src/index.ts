import type { PersonalInbox, SharedInbox, StorageBuckets } from "../index.js";
import { StorageBuckets as CloudflareStorageBuckets } from "./buckets/custom-cloudflare/index.js";
import { Inboxes as CloudflareInboxes } from "./inboxes/custom-cloudflare/index.js";
import { DecentralizedIdentifiers } from "./dids/did-web-plc/index.js";
import { verifyHTTPSEndpoint } from "./common/custom-cloudflare/http.js";

import { AuthorizationIssuers } from "./auth/oauth2/index.js";
import { AccountProviders } from "./account-providers/custom-cloudflare/index.js";
export { AuthorizationIssuers, AccountProviders };

export function createLoginServices() {
  const authorizationIssuers = new AuthorizationIssuers();
  const accountProviders = new AccountProviders();
  return {
    authorizationIssuers,
    accountProviders,
    captureLoginCallback() {
      if (typeof window === "undefined") return;
      const url = new URL(window.location.href);
      return accountProviders.captureCallback(url) ?? authorizationIssuers.captureCallback(url);
    },
  };
}
export { DecentralizedIdentifiers };

function httpsAdapter<T>(adapter: T): (endpoint: string) => T {
  return endpoint => {
    verifyHTTPSEndpoint(endpoint);
    return adapter;
  };
}

export function createStorageBucketAdapter(): (endpoint: string) => StorageBuckets {
  return httpsAdapter(new CloudflareStorageBuckets());
}

export interface InboxAdapters {
  shared(endpoint: string): SharedInbox;
  personal(endpoint: string): PersonalInbox;
}

export function createInboxAdapters(dids = new DecentralizedIdentifiers()): InboxAdapters {
  return {
    shared: httpsAdapter(new CloudflareInboxes()),
    personal: httpsAdapter(new CloudflareInboxes(dids)),
  };
}
