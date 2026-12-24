import type { AccountProviders as AccountProvidersAPI } from "../../../index.js";
import { enum as enum_, object, string, url, type infer as infer_ } from "zod/mini";
import { loginWithBrowser, restoreReturnUrl } from "../../common/browser-login.js";
import { ExpiringStorage } from "../../../../0-shared/expiring-storage.js";

const requestParam = "graffitiIdentityRequest";
const pending = new ExpiringStorage("graffiti-pending-identity:");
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

  async readCallback(requestId: string) {
    if (typeof window === "undefined") return;
    const callback = new URL(window.location.href);
    if (callback.searchParams.get(requestParam) !== requestId) return;

    const request = AccountRequest.safeParse(pending.load(requestId));
    if (!request.success || !restoreReturnUrl(callback, request.data.returnUrl)) return;

    pending.remove(requestId);
    return returnedActor(callback, requestId, request.data.action);
  }
}
