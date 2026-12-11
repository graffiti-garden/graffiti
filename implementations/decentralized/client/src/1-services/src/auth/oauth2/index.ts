import {
  authorizationCodeGrant, buildAuthorizationUrl, discovery, randomState,
  tokenRevocation, type Configuration,
} from "openid-client";
import { array, object, string, url, type infer as infer_ } from "zod/mini";
import type { AuthorizationIssuers as AuthorizationIssuersAPI } from "../../../index.js";
import { loginWithBrowser } from "../../common/browser-login.js";
import { PendingLoginStorage } from "../../../../shared/pending-login-storage.js";

const OAuthRequest = object({
  requestId: string(),
  issuerEndpoint: url(),
  serviceEndpoints: array(url()),
  returnUrl: url(),
});
type OAuthRequest = infer_<typeof OAuthRequest>;
const statePrefix = "graffiti-oauth-";
const pending = new PendingLoginStorage("graffiti-pending-oauth:");

function configuration(issuerEndpoint: string) {
  if (!issuerEndpoint.startsWith("oauth2:")) {
    throw new Error(`Unrecognized authorization endpoint: ${issuerEndpoint}`);
  }
  return discovery(new URL(issuerEndpoint.slice("oauth2:".length)), "graffiti-client");
}

async function exchange(config: Configuration, callback: URL, state: string, endpoints: string[]) {
  const grant = await authorizationCodeGrant(config, callback, { expectedState: state });
  const granted = grant.scope?.split(" ").map(decodeURIComponent) ?? endpoints;
  if (!endpoints.every(endpoint => granted.includes(endpoint))) {
    throw new Error("Not all requested service endpoints were granted.");
  }
  return grant.access_token;
}

export class AuthorizationIssuers implements AuthorizationIssuersAPI {
  private callback?: { url: URL; state: string; request: OAuthRequest };

  async authorize(issuerEndpoint: string, serviceEndpoints: string[]) {
    const config = await configuration(issuerEndpoint);
    const state = statePrefix + randomState();
    const destination = (returnUrl: URL) => buildAuthorizationUrl(config, {
      state, scope: serviceEndpoints.map(encodeURIComponent).join(" "),
      redirect_uri: returnUrl.origin + returnUrl.pathname,
    });
    if (typeof window === "undefined") {
      const token = await loginWithBrowser(destination, url => exchange(config, url, state, serviceEndpoints));
      return { token };
    }

    const returnUrl = window.location.href;
    const redirect = destination(new URL(returnUrl));
    const requestId = crypto.randomUUID();
    pending.save(state, { requestId, issuerEndpoint, serviceEndpoints, returnUrl });
    return { redirect, requestId };
  }

  // Called once at startup, before an application router can change the URL.
  captureCallback(url: URL) {
    const state = url.searchParams.get("state");
    if (!state?.startsWith(statePrefix)) return;
    const parsed = OAuthRequest.safeParse(pending.load(state));
    if (!parsed.success) throw new Error("Login expired or missing authorization state. Please start again.");
    const request = parsed.data;
    const original = new URL(request.returnUrl);
    if (original.origin !== url.origin || original.pathname !== url.pathname) {
      throw new Error("Login returned to the wrong page.");
    }
    pending.remove(state);
    this.callback = { url, state, request };
    window.history.replaceState(window.history.state, "", original.href);
    return request.requestId;
  }

  async readCallback(requestId: string) {
    const callback = this.callback;
    if (!callback || callback.request.requestId !== requestId) throw new Error("No matching authorization return.");
    this.callback = undefined;
    const { issuerEndpoint, serviceEndpoints } = callback.request;
    return exchange(await configuration(issuerEndpoint), callback.url, callback.state, serviceEndpoints);
  }

  async revoke(issuerEndpoint: string, token: string) {
    await tokenRevocation(await configuration(issuerEndpoint), token);
  }
}
