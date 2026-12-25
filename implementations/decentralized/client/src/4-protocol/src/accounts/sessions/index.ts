import type {
  Graffiti,
  GraffitiLoginEvent,
  GraffitiLogoutEvent,
  GraffitiSession,
  GraffitiSessionInitializedEvent,
} from "@graffiti-garden/api";
import {
  GraffitiErrorUnauthorized,
  type AccountProviders,
  type Redirect,
  type AuthorizationIssuers,
  type DecentralizedIdentifiers,
  type StorageBuckets,
  type Inboxes,
} from "../../../../1-services/index.js";
import { loginEndpoints } from "../endpoints.js";
import { LoginAttempts, type LoginAttempt } from "./login-attempt.js";
import { SessionStore } from "./session-store.js";

export type AuthorizedService = {
  token: string;
  serviceEndpoint: string;
};

export class Sessions {
  sessionEvents: Graffiti["sessionEvents"] = new EventTarget();
  readonly loginAttempts: LoginAttempts;
  onLoginFinish?: () => void;
  /** Keep a failed attempt open for the UI to retry; otherwise finish with an error. */
  onLoginError?: (attempt: LoginAttempt, error: Error, actor?: string) => void;
  initialAuthorizationNavigation: "assign" | "replace" = "assign";
  private readonly store = new SessionStore(this.sessionEvents);
  private readonly pendingLogins = new WeakSet<LoginAttempt>();

  private redirect(
    attempt: LoginAttempt,
    { redirect, requestId }: Redirect,
    navigation: "assign" | "replace",
  ) {
    if (this.loginAttempts.current !== attempt) return;
    this.loginAttempts.saveRedirect(attempt, requestId);
    if (navigation === "assign") {
      // Back can restore this very document, including its pending login dialog.
      window.addEventListener(
        "pageshow",
        (event) => {
          if (event.persisted) {
            this.loginAttempts.finish(attempt, {
              error: new Error("User cancelled login"),
            });
          }
        },
        { once: true },
      );
    }
    window.location[navigation](redirect.href);
  }

  private async authorizeNext(attempt: LoginAttempt, navigation: "assign" | "replace") {
    const progress = attempt.authorization!;
    const [issuer, services] = progress.servicesByAuthorization[progress.tokens.length];
    const result = await this.services.authorizationIssuers.authorize(
      issuer,
      services.map((s) => s.endpoint),
    );
    if ("redirect" in result) {
      this.redirect(attempt, result, navigation);
    } else {
      await this.acceptToken(attempt, issuer, result.token);
    }
  }

  private async acceptToken(
    attempt: LoginAttempt,
    issuer: string,
    token: string,
  ): Promise<void> {
    if (this.loginAttempts.current !== attempt) {
      await this.services.authorizationIssuers.revoke(issuer, token);
      return;
    }
    this.loginAttempts.endRequest(attempt);
    const progress = attempt.authorization!;
    progress.tokens.push(token);
    if (progress.tokens.length < progress.servicesByAuthorization.length)
      return await this.authorizeNext(attempt, "replace");

    // A fresh authorization is a new login even when the actor is unchanged.
    const { actor } = progress;
    this.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail: { actor } }));
    this.store.save(progress);
    this.loginAttempts.finish(attempt, { session: { actor } });
  }

  private async authorizeActor(
    actor: string,
    attempt: LoginAttempt,
    initialAuthorizationNavigation: "assign" | "replace",
  ) {
    // First look to see if we're already logged in
    const existingSession = this.store.find(actor);
    if (existingSession) {
      this.loginAttempts.finish(attempt, { session: { actor } });
      return;
    }

    const document = await this.services.dids.resolve(actor);
    const endpoints = loginEndpoints(document, actor);

    // Each issuer can authorize several services in one grant. Keep them in
    // DID order so a redirect resumes with the same next issuer.
    const issuers = await Promise.all(
      endpoints.map(async ({ type, endpoint }) => {
        const service =
          type === "bucket" ? this.services.storageBuckets : this.services.inboxes;
        return service.getAuthorizationEndpoint(endpoint);
      }),
    );
    const byIssuer = new Map<string, typeof endpoints>();
    for (const [index, endpoint] of endpoints.entries()) {
      const issuer = issuers[index];
      const group = byIssuer.get(issuer);
      if (group) group.push(endpoint);
      else byIssuer.set(issuer, [endpoint]);
    }

    if (this.loginAttempts.current !== attempt) return;
    attempt.authorization = {
      actor,
      tokens: [],
      servicesByAuthorization: [...byIssuer],
    };
    await this.authorizeNext(attempt, initialAuthorizationNavigation);
  }

  // Both logout and an unfinished login can leave grants at several issuers.
  // Try all of them even if one issuer is offline.
  private async revokeGrants({
    tokens,
    servicesByAuthorization,
  }: NonNullable<LoginAttempt["authorization"]>) {
    let failure: unknown;
    for (let i = tokens.length - 1; i >= 0; i--) {
      const [issuer] = servicesByAuthorization[i];
      try {
        await this.services.authorizationIssuers.revoke(issuer, tokens[i]);
      } catch (error) {
        if (!(error instanceof GraffitiErrorUnauthorized)) failure ??= error;
      }
    }
    if (failure) throw failure;
  }

  private handleLoginError(attempt: LoginAttempt, error: unknown, actor?: string) {
    if (this.loginAttempts.current !== attempt) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    if (this.onLoginError) {
      this.loginAttempts.cancelAuthorization(attempt);
      this.onLoginError(attempt, failure, actor);
    } else {
      this.loginAttempts.finish(attempt, {
        error: failure,
        session: actor ? { actor } : undefined,
      });
    }
  }

  private async startLogin(
    attempt: LoginAttempt,
    identify: () => ReturnType<AccountProviders["choose"]>,
    navigation: "assign" | "replace",
  ) {
    if (
      this.loginAttempts.current !== attempt ||
      attempt.requestId ||
      attempt.authorization ||
      this.pendingLogins.has(attempt)
    )
      return;
    this.pendingLogins.add(attempt);
    let actor: string | undefined;
    try {
      const result = await identify();
      if (this.loginAttempts.current !== attempt) return;
      if ("redirect" in result) {
        this.redirect(attempt, result, navigation);
      } else {
        actor = result.actor;
        await this.authorizeActor(actor, attempt, navigation);
      }
    } catch (error) {
      this.handleLoginError(attempt, error, actor);
    } finally {
      this.pendingLogins.delete(attempt);
    }
  }

  async login(
    actor: string,
    attempt = this.loginAttempts.begin(),
    navigation: "assign" | "replace" = this.initialAuthorizationNavigation,
  ) {
    return this.startLogin(attempt, async () => ({ actor }), navigation);
  }

  private async resumeLogin(
    attempt: LoginAttempt & { requestId: string },
    callback: PromiseSettledResult<string | undefined>,
  ) {
    if (callback.status === "rejected") {
      this.loginAttempts.resume(attempt);
      this.handleLoginError(attempt, callback.reason, attempt.authorization?.actor);
      return;
    }
    if (callback.value === undefined) return;
    this.loginAttempts.resume(attempt);
    try {
      if (attempt.authorization) {
        const { servicesByAuthorization, tokens } = attempt.authorization;
        const [issuer] = servicesByAuthorization[tokens.length];
        await this.acceptToken(attempt, issuer, callback.value);
      } else if (this.loginAttempts.current === attempt) {
        await this.login(callback.value, attempt, "replace");
      }
    } catch (error) {
      this.handleLoginError(attempt, error, attempt.authorization?.actor);
    }
  }

  constructor(
    protected readonly services: {
      readonly dids: DecentralizedIdentifiers;
      readonly authorizationIssuers: AuthorizationIssuers;
      readonly accountProviders: AccountProviders;
      readonly storageBuckets: Pick<StorageBuckets, "getAuthorizationEndpoint">;
      readonly inboxes: Pick<Inboxes, "getAuthorizationEndpoint">;
    },
  ) {
    this.loginAttempts = new LoginAttempts(
      this.sessionEvents,
      () => this.onLoginFinish?.(),
      (progress) => {
        // Cleanup must not delay a retry or replace the original login error.
        void this.revokeGrants(progress).catch((error) =>
          console.warn("Could not revoke an unfinished login:", error),
        );
      },
    );
    // Let each service read the return before an application router changes the URL.
    const attempts = this.loginAttempts.pending();
    const callbacks = Promise.allSettled(
      attempts.map((attempt) => {
        const service = attempt.authorization
          ? services.authorizationIssuers
          : services.accountProviders;
        return service.readCallback(attempt.requestId);
      }),
    );

    (async () => {
      // Give applications time to subscribe to both restored and explicit logins.
      await new Promise((resolve) => setTimeout(resolve, 0));

      const current = this.store.restore();
      // Restore immediately, including offline. A revoked token is discarded
      // when an authenticated operation receives an unauthorized response.
      for (const session of current) {
        const loginEvent: GraffitiLoginEvent = new CustomEvent("login", {
          detail: { session: { actor: session.actor } },
        });
        this.sessionEvents.dispatchEvent(loginEvent);
      }

      for (const [index, callback] of (await callbacks).entries()) {
        await this.resumeLogin(attempts[index], callback);
      }

      // Send own initialized event
      const initializedEvent: GraffitiSessionInitializedEvent = new CustomEvent(
        "initialized",
      );
      this.sessionEvents.dispatchEvent(initializedEvent);
    })();
  }

  forget(actor: string) {
    this.store.forget(actor);
  }

  /**
   * Only sign out the login that started the request. The same actor
   * may have signed in again before we learned their token was revoked.
   */
  onUnauthorized(session?: GraffitiSession | null) {
    const actor = session?.actor;
    const login = actor && this.store.localLogin(actor);
    return (error: unknown) => {
      if (!(error instanceof GraffitiErrorUnauthorized) || !actor) return;
      if (this.store.localLogin(actor) === login) this.forget(actor);
    };
  }

  async withSessionErrors<T>(
    session: GraffitiSession | null | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const onUnauthorized = this.onUnauthorized(session);
    try {
      return await work();
    } catch (error) {
      onUnauthorized(error);
      throw error;
    }
  }

  async selectIdentity(
    action: "choose" | "create",
    endpoint: string,
    attempt: LoginAttempt,
  ) {
    return this.startLogin(
      attempt,
      () => this.services.accountProviders[action](endpoint),
      this.initialAuthorizationNavigation,
    );
  }

  async logout(actor: string, options?: Parameters<Graffiti["logout"]>[1]) {
    let detail: GraffitiLogoutEvent["detail"] = {
      actor,
      state: options?.state,
    };
    try {
      const session = this.store.find(actor);
      if (!session) throw new Error(`No session found for actor ${actor}`);

      this.store.remove(session);
      await this.revokeGrants(session);
    } catch (error) {
      detail = {
        ...detail,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    this.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail }));
  }

  /** Look up the current grant for each service in this session. */
  resolveSession(session: GraffitiSession) {
    const grants = this.store.requireSession(session);
    let storageBucket: AuthorizedService | undefined;
    let personalInbox: AuthorizedService | undefined;
    const sharedInboxes: AuthorizedService[] = [];
    for (const [i, [, services]] of grants.servicesByAuthorization.entries()) {
      for (const { type, endpoint } of services) {
        const grant = { token: grants.tokens[i], serviceEndpoint: endpoint };
        if (type === "bucket") storageBucket = grant;
        else if (type === "personal-inbox") personalInbox = grant;
        else sharedInboxes.push(grant);
      }
    }
    if (!storageBucket || !personalInbox || !sharedInboxes.length)
      throw new Error("Incomplete session");
    return { actor: grants.actor, storageBucket, personalInbox, sharedInboxes };
  }
}
