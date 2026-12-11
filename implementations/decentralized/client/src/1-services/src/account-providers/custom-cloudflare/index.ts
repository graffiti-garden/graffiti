import type { AccountProviders as AccountProvidersAPI } from "../../../index.js";
import { enum as enum_, object, string, url, type infer as infer_ } from "zod/mini";
import { loginWithBrowser } from "../../common/browser-login.js";
import { PendingLoginStorage } from "../../../../shared/pending-login-storage.js";

const requestParam = "graffitiIdentityRequest";
const pending = new PendingLoginStorage("graffiti-pending-identity:");
const AccountRequest = object({ returnUrl: url(), action: enum_(["create", "choose"]) });
type AccountAction = infer_<typeof AccountRequest>["action"];
const AccountProviderMetadata = object({ create: string(), choose: string() });

function httpsUrl(value: string, base?: string) {
  const url = new URL(value, base);
  if (!value.trim() || url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Account providers require HTTPS URLs without credentials.");
  }
  return url;
}

async function discoverAccountPage(providerEndpoint: string, action: AccountAction) {
  const { origin } = httpsUrl(providerEndpoint);
  const metadataUrl = new URL("/.well-known/graffiti-account-provider.json", origin);
  const response = await fetch(metadataUrl, { credentials: "omit", redirect: "error" });
  if (!response.ok) {
    throw new Error(`Could not load account provider configuration from ${origin} (HTTP ${response.status}).`);
  }
  const metadata = AccountProviderMetadata.safeParse(await response.json().catch(() => null));
  if (!metadata.success) throw new Error(`Invalid account provider configuration from ${origin}.`);
  return httpsUrl(metadata.data[action], origin);
}

function returnedActor(url: URL, requestId: string, action: AccountAction) {
  if (url.searchParams.get(requestParam) !== requestId) throw new Error("No matching identity return.");
  const encoded = url.searchParams.get("actor");
  if (!encoded) {
    throw new Error(action === "create" ? "Account creation was cancelled." : "Account selection was cancelled.");
  }
  const actor = decodeURIComponent(encoded);
  if (!actor.startsWith("did:")) throw new Error("The provider returned an invalid actor.");
  return actor;
}

export class AccountProviders implements AccountProvidersAPI {
  private callback?: { requestId: string; url: URL; action: AccountAction };

  async create(providerEndpoint: string) {
    return this.start(providerEndpoint, "create");
  }

  async choose(providerEndpoint: string) {
    return this.start(providerEndpoint, "choose");
  }

  private async start(providerEndpoint: string, action: AccountAction) {
    const endpoint = await discoverAccountPage(providerEndpoint, action);
    const requestId = crypto.randomUUID();
    const destination = (returnUrl: URL) => {
      returnUrl.searchParams.set(requestParam, requestId);
      // The hosted registration page decodes the return URL one extra time.
      endpoint.searchParams.set("redirect_uri", action === "create" ? encodeURIComponent(returnUrl.href) : returnUrl.href);
      return endpoint;
    };
    if (typeof window === "undefined") {
      const actor = await loginWithBrowser(destination, async url => returnedActor(url, requestId, action));
      return { actor };
    }
    const returnUrl = new URL(window.location.href);
    pending.save(requestId, { returnUrl: returnUrl.href, action });
    returnUrl.search = "";
    returnUrl.hash = "";
    return { redirect: destination(returnUrl), requestId };
  }

  captureCallback(url: URL) {
    const requestId = url.searchParams.get(requestParam);
    if (!requestId) return;
    const saved = pending.load(requestId);
    const request = AccountRequest.safeParse(typeof saved === "string" ? { returnUrl: saved, action: "choose" } : saved);
    if (!request.success) throw new Error("Login expired or missing identity request.");
    const original = new URL(request.data.returnUrl);
    if (original.origin !== url.origin || original.pathname !== url.pathname) throw new Error("Login returned to the wrong page.");
    pending.remove(requestId);
    this.callback = { requestId, url, action: request.data.action };
    window.history.replaceState(window.history.state, "", original.href);
    return requestId;
  }

  async readCallback(requestId: string) {
    const callback = this.callback;
    if (!callback || callback.requestId !== requestId) throw new Error("No matching identity return.");
    this.callback = undefined;
    return returnedActor(callback.url, requestId, callback.action);
  }
}
