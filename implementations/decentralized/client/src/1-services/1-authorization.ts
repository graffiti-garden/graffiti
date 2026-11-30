import {
  discovery,
  randomState,
  buildAuthorizationUrl,
  authorizationCodeGrant,
  tokenRevocation,
} from "openid-client";
import {
  type infer as infer_,
  string,
  url,
  array,
  object,
  optional,
  nullable,
  instanceof as instanceof_,
  undefined as undefined_,
  intersection,
  union,
} from "zod/mini";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { bearerToken } from "./utilities";
import { ownerCredentials } from "./owner-authorization";

const AUTHORIZATION_ENDPOINT_METHOD_PREFIX_OAUTH2 = "oauth2:";

export class Authorization {
  eventTarget: EventTarget = new EventTarget();
  private activeLoginId?: string;
  private activeState?: string;
  readonly completingLoginId?: string;

  constructor() {
    // Extract oauth redirect synchronously so the route
    // can be changed before any SPA routers (e.g. vue router)
    // start messing with things
    let oauthPromise: Promise<void> | undefined;
    let error: Error | undefined;
    try {
      oauthPromise = this.completeOauth();
    } catch (e) {
      error = e instanceof Error ? e : new Error(String(e));
    }
    // A promise means a recognized redirect is resuming this particular login.
    this.completingLoginId = oauthPromise ? this.activeLoginId : undefined;

    (async () => {
      // Allow listeners to be added first
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Complete the oauth flow
      await oauthPromise;

      // Send an initialized event
      const initializedEvent: InitializedEvent = new CustomEvent("initialized", {
        detail: error ? { error } : undefined,
      });
      this.eventTarget.dispatchEvent(initializedEvent);
    })();
  }

  async login(...args: Parameters<typeof this.login_>): Promise<void> {
    this.activeLoginId = args[1];
    try {
      await this.login_(...args);
    } catch (e) {
      if (this.activeLoginId !== args[1]) return;
      const error = e instanceof Error ? e : new Error("Unknown error");
      const detail: LoginEvent["detail"] = { loginId: args[1], error };
      this.eventTarget.dispatchEvent(new CustomEvent("login", { detail }));
    }
  }
  protected async login_(
    authorizationEndpoint: string,
    loginId: string,
    serviceEndpoints: string[],
    navigation: "assign" | "replace",
  ): Promise<void> {
    const configuration = await this.getAuthorizationConfiguration(
      authorizationEndpoint,
    );

    if (this.activeLoginId !== loginId) return;

    const scope = serviceEndpoints.map(encodeURIComponent).join(" ");
    const state = randomState();

    let redirectUri: string;
    let waitForCallback: Promise<void> | undefined = undefined;
    if (typeof window !== "undefined") {
      // If in a browser, prepare for a redirect by
      // storing the configuration, expected state,
      // current URL, and endpoints under this OAuth state
      redirectUri = window.location.href;
      const data: infer_<typeof OAuth2LoginDataSchema> = {
        loginId,
        redirectUri,
        authorizationEndpoint,
        state,
        serviceEndpoints,
      };
      pendingOAuth.save(state, data);
      this.activeState = state;
    } else {
      // Otherwise, in node, start a local server to receive the callback
      const http = await import("node:http").catch((e) => {
        throw new Error(
          "Unrecognized environment: cannot find window or node:http",
        );
      });
      const server = http.createServer();

      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "::1", resolve);
        });
      } catch (e) {
        try {
          server.close();
        } catch {}
        throw new Error("Failed to start local oauth callback server.");
      }

      const address = server.address();
      if (!address) {
        try {
          server.close();
        } catch {}
        throw new Error("Failed to get local oauth callback server address.");
      }
      redirectUri =
        typeof address === "string"
          ? `http://${address}`
          : `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;

      // Wait for a callback request
      waitForCallback = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => {
            try {
              server.close();
            } catch {}
            reject("Oauth callback timed out.");
          },
          5 * 60 * 1000, // 5 minutes
        );

        const sockets = new Set<Socket>();
        server.on("connection", (socket: Socket) => {
          sockets.add(socket);
          socket.on("close", () => {
            sockets.delete(socket);
          });
        });

        // Set up the actual request handler
        const onRequest = async (req: IncomingMessage, res: ServerResponse) => {
          try {
            const callbackUrl = new URL(req.url ?? "/", redirectUri);
            await this.onCallbackUrl({
              loginId,
              authorizationEndpoint,
              callbackUrl,
              configuration,
              expectedState: state,
              serviceEndpoints,
            });

            res.statusCode = 200;
            res.setHeader("Content-Type", "text/plain");
            res.end("You may now close this window.");
          } catch (e) {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain");
            res.end("Error processing OAuth callback.");

            reject(e);
          } finally {
            clearTimeout(timeout);
            server.off("request", onRequest);

            for (const socket of sockets) {
              socket.destroy();
            }

            server.close(() => resolve());
          }
        };

        server.on("request", onRequest);
      });
    }

    // Construct the authorization URL
    const redirectUriStripped = new URL(redirectUri);
    redirectUriStripped.hash = "";
    redirectUriStripped.search = "";

    const redirectTo = buildAuthorizationUrl(configuration, {
      scope,
      redirect_uri: redirectUriStripped.toString(),
      state,
    });

    // Either redirect (browser) or print the URL and wait (node)
    if (typeof window !== "undefined") {
      if (navigation === "assign") {
        window.location.assign(redirectTo.toString());
      } else {
        window.location.replace(redirectTo.toString());
      }
    } else {
      console.log("Please open the following URL in your browser:");
      console.log(redirectTo.toString());
      await waitForCallback;
    }
  }

  // Invalidate an ended attempt so in-flight OAuth work cannot redirect or emit
  // a login result later. Also discard any saved redirect state for that attempt.
  endLogin(loginId: string) {
    if (this.activeLoginId !== loginId) return;
    this.activeLoginId = undefined;
    if (this.activeState) pendingOAuth.remove(this.activeState);
    this.activeState = undefined;
  }

  protected completeOauth() {
    if (typeof window === "undefined") return;
    const callbackUrl = new URL(window.location.href);
    const params = callbackUrl.searchParams;
    if (!params.has("code") && !params.has("error") && !params.has("actor")) return;

    const stateId = params.get("state");
    if (!stateId) return;
    const data = pendingOAuth.load(stateId);
    if (!data) throw new Error("Login expired or missing authorization state. Please start again.");
    const parseResult = OAuth2LoginDataSchema.safeParse(data);
    if (!parseResult.success) throw new Error("Invalid login authorization state. Please start again.");

    const {
      loginId,
      redirectUri,
      authorizationEndpoint,
      state,
      serviceEndpoints,
    } = parseResult.data;
    this.activeLoginId = loginId;

    // Make sure that we redirected back to the correct page
    const expectedUrl = new URL(redirectUri);
    if (expectedUrl.pathname !== callbackUrl.pathname) throw new Error("Login returned to the wrong page.");
    pendingOAuth.remove(stateId);

    // Restore the hash and query parameters to the expected URL,
    // removing the code, state, and error parameters
    const selectedActor = params.get("actor");
    if (selectedActor) expectedUrl.searchParams.set("actor", selectedActor);
    window.history.replaceState({}, document.title, expectedUrl.toString());
    // Graffiti providers can return a different account instead of granting a token.
    if (selectedActor) return Promise.resolve();

    return new Promise<void>((resolve) => setTimeout(resolve, 0))
      .then(() => this.getAuthorizationConfiguration(authorizationEndpoint))
      .then((configuration) =>
        this.onCallbackUrl({
          loginId,
          authorizationEndpoint,
          callbackUrl,
          configuration,
          expectedState: state,
          serviceEndpoints,
        }),
      )
      .catch((e) => {
        if (this.activeLoginId !== loginId) return;
        const error = e instanceof Error ? e : new Error("Unknown error");
        const detail: LoginEvent["detail"] = { loginId, error };
        this.eventTarget.dispatchEvent(new CustomEvent("login", { detail }));
      });
  }

  protected async onCallbackUrl(args: {
    loginId: string;
    authorizationEndpoint: string;
    callbackUrl: URL;
    configuration: any;
    expectedState: string;
    serviceEndpoints: string[];
  }) {
    const {
      loginId,
      callbackUrl,
      configuration,
      expectedState,
      serviceEndpoints,
    } = args;

    // Resumption may have been rejected by Sessions while initialization was pending.
    if (this.activeLoginId !== loginId) return;
    const response = await authorizationCodeGrant(configuration, callbackUrl, {
      expectedState,
    });

    if (this.activeLoginId !== loginId) return;
    const scope = response.scope;
    const grantedEndpoints =
      scope?.split(" ").map(decodeURIComponent) || serviceEndpoints;

    // Make sure granted endpoints cover the requested endpoints
    if (
      !serviceEndpoints.every((endpoint) => grantedEndpoints.includes(endpoint))
    ) {
      throw new Error("Not all requested service endpoints were granted.");
    }
    const account = typeof response.graffiti_account === "string" ? response.graffiti_account : [...grantedEndpoints].sort();
    const token = await ownerCredentials.grant(response.access_token, JSON.stringify([args.authorizationEndpoint, account]));
    if (this.activeLoginId !== loginId) return;

    // Send a logged in event
    const loginEvent: LoginEvent = new CustomEvent("login", {
      detail: {
        loginId,
        token,
      },
    });
    this.eventTarget.dispatchEvent(loginEvent);
  }

  async logout(authorizationEndpoint: string, token: string): Promise<void> {
    const configuration = await this.getAuthorizationConfiguration(authorizationEndpoint);
    await tokenRevocation(configuration, bearerToken(token));
  }

  protected async getAuthorizationConfiguration(
    authorizationEndpoint: string,
  ): Promise<any> {
    // Parse the authorization endpoint
    if (
      !authorizationEndpoint.startsWith(
        AUTHORIZATION_ENDPOINT_METHOD_PREFIX_OAUTH2,
      )
    ) {
      throw new Error(
        `Unrecognized authorization endpoint method: ${authorizationEndpoint}`,
      );
    }
    const issuer = authorizationEndpoint.slice(
      AUTHORIZATION_ENDPOINT_METHOD_PREFIX_OAUTH2.length,
    );

    // Look up the oauth configuration
    let issuerUrl: URL;
    try {
      issuerUrl = new URL(issuer);
    } catch (e) {
      throw new Error("Invalid issuer URL.");
    }

    return await discovery(issuerUrl, "graffiti-client");
  }
}

export const LoginEventDetailSchema = intersection(
  object({
    loginId: string(),
  }),
  union([
    object({ token: string(), error: optional(undefined_()) }),
    object({ error: instanceof_(Error) }),
  ]),
);

export const InitializedEventDetailSchema = optional(
  nullable(
    object({
      error: optional(instanceof_(Error)),
    }),
  ),
);

export type LoginEvent = CustomEvent<infer_<typeof LoginEventDetailSchema>>;
export type InitializedEvent = CustomEvent<
  infer_<typeof InitializedEventDetailSchema>
>;

const OAuth2LoginDataSchema = object({
  loginId: string(),
  redirectUri: url(),
  authorizationEndpoint: url(),
  state: string(),
  serviceEndpoints: array(url()),
});

const maxAge = 10 * 60 * 1000;

/** Redirect state keyed by an unpredictable ID, independent of a tab's sessionStorage. */
export class PendingLoginStorage {
  constructor(private prefix: string) {}

  save(id: string, value: unknown) {
    if (typeof window === "undefined") return;
    const storage = window.localStorage;
    // Expired, abandoned redirects must not accumulate indefinitely.
    for (let i = storage.length - 1; i >= 0; i--) {
      const key = storage.key(i);
      if (key?.startsWith(this.prefix)) this.read(key);
    }
    storage.setItem(this.prefix + id, JSON.stringify({
      expiresAt: Date.now() + maxAge, value,
    }));
  }

  load(id: string): unknown {
    if (typeof window === "undefined") return;
    return this.read(this.prefix + id);
  }

  remove(id: string) {
    if (typeof window !== "undefined") window.localStorage.removeItem(this.prefix + id);
  }

  private read(key: string): unknown {
    const saved = window.localStorage.getItem(key);
    if (!saved) return;
    try {
      const record = JSON.parse(saved);
      if (Number.isFinite(record?.expiresAt) && record.expiresAt > Date.now()) {
        return record.value;
      }
    } catch { /* Discard malformed or expired state. */ }
    window.localStorage.removeItem(key);
  }
}

const pendingOAuth = new PendingLoginStorage("graffiti-pending-oauth:");
