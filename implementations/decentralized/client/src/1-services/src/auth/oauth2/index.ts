import {
  authorizationCodeGrant, buildAuthorizationUrl, discovery, randomState,
  tokenRevocation, type Configuration,
} from "openid-client";
import { array, object, url } from "zod/mini";
import type { AuthorizationIssuers as AuthorizationIssuersAPI } from "../../../index.js";
import { loginWithBrowser, restoreReturnUrl } from "../../common/browser-login.js";
import { ExpiringStorage } from "../../../../0-shared/expiring-storage.js";

const OAuthRequest = object({
  issuerEndpoint: url(),
  serviceEndpoints: array(url()),
  returnUrl: url(),
});
const pending = new ExpiringStorage("graffiti-pending-oauth:");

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
  async authorize(issuerEndpoint: string, serviceEndpoints: string[]) {
    const config = await configuration(issuerEndpoint);
    const state = "graffiti-oauth-" + randomState();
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
    pending.save(state, { issuerEndpoint, serviceEndpoints, returnUrl });
    return { redirect, requestId: state };
  }

  async readCallback(requestId: string) {
    if (typeof window === "undefined") return;
    const callback = new URL(window.location.href);
    if (callback.searchParams.get("state") !== requestId) return;

    const request = OAuthRequest.safeParse(pending.load(requestId));
    if (!request.success || !restoreReturnUrl(callback, request.data.returnUrl)) return;

    pending.remove(requestId);
    const { issuerEndpoint, serviceEndpoints } = request.data;
    return exchange(await configuration(issuerEndpoint), callback, requestId, serviceEndpoints);
  }

  async revoke(issuerEndpoint: string, token: string) {
    await tokenRevocation(await configuration(issuerEndpoint), token);
  }
}
