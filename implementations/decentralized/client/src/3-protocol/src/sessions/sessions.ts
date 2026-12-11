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
} from "../../../1-services/index.js";
import type { InboxAdapters } from "../../../1-services/src/index.js";
import type { Service } from "did-resolver";
import {
  readCookie,
  readSavedLogin,
  writeSavedLogin,
  writeCookie,
} from "./browser-storage.js";
import {
  type infer as infer_,
  extend,
  array,
  string,
  object,
  url,
} from "zod/mini";
import { LoginAttempts, AuthorizationProgressSchema, type LoginAttempt } from "./login-attempt.js";

export const DID_SERVICE_TYPE_GRAFFITI_INBOX = "GraffitiInbox";
export const DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET = "GraffitiStorageBucket";
export const DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX = "#graffitiPersonalInbox";
export const DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET = "#graffitiStorageBucket";
export const DID_SERVICE_ID_GRAFFITI_SHARED_INBOX_PREFIX =
  "#graffitiSharedInbox_";

export class Sessions {
  sessionEvents: Graffiti["sessionEvents"] = new EventTarget();
  readonly loginAttempts: LoginAttempts;
  onLoginFinish?: () => void;
  /** Keep a failed attempt open for the UI to retry; otherwise finish with an error. */
  onLoginError?: (attempt: LoginAttempt, error: Error, actor?: string) => void;
  initialAuthorizationNavigation: "assign" | "replace" = "assign";
  // Cookies may end these logins, but cannot silently replace this instance's credentials.
  private browserSessions?: StoredSession[];
  private readonly pendingLogins = new WeakSet<LoginAttempt>();

  constructor(
    protected readonly services: {
      readonly dids: DecentralizedIdentifiers;
      readonly authorizationIssuers: AuthorizationIssuers;
      readonly accountProviders: AccountProviders;
      captureLoginCallback(): string | undefined;
      readonly storageBucket: (endpoint: string) => StorageBuckets;
      readonly inboxes: InboxAdapters;
    },
  ) {
    this.loginAttempts = new LoginAttempts(this.sessionEvents, () => this.onLoginFinish?.());
    let initializationError: Error | undefined;
    let resumed: LoginAttempt | undefined;
    try {
      const requestId = services.captureLoginCallback();
      if (requestId) resumed = this.loginAttempts.restore(requestId);
    } catch (error) {
      initializationError = error instanceof Error ? error : new Error(String(error));
    }

    (async () => {
      // Give applications time to subscribe to both restored and explicit logins.
      await new Promise(resolve => setTimeout(resolve, 0));

      // Announce changed logins before restoring identity. Wrappers can then
      // discard state belonging to the previous login, even for the same actor.
      const previous = parseSessions(readSavedLogin(SESSION_STORAGE_KEY));
      const current = this.loggedInSessions;
      if (typeof window !== "undefined") {
        for (const actor of new Set([...previous, ...current].map(s => s.actor))) {
          if (!sameLogin(previous.find(s => s.actor === actor), current.find(s => s.actor === actor))) {
            this.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail: { actor } }));
          }
        }
        // Save a copy for the next load, when shared cookies may be unavailable.
        writeSavedLogin(SESSION_STORAGE_KEY, JSON.stringify(current));
      }
      // Restore immediately, including offline. A revoked token is discarded
      // when an authenticated operation receives an unauthorized response.
      for (const session of current) {
        const loginEvent: GraffitiLoginEvent = new CustomEvent("login", {
          detail: { session: { actor: session.actor } },
        });
        this.sessionEvents.dispatchEvent(loginEvent);
      }

      if (resumed?.requestId) await this.resumeLogin(resumed, resumed.requestId);

      // Send own initialized event
      const initializedEvent: GraffitiSessionInitializedEvent = new CustomEvent(
        "initialized",
        { detail: initializationError ? { error: initializationError } : undefined },
      );
      this.sessionEvents.dispatchEvent(initializedEvent);
    })();
  }

  /** Forget a rejected credential locally; the server already considers it invalid. */
  forget(actor: string) {
    // The rejected request used this instance's credentials, not a newer copy
    // that another tab may have written in the meantime.
    const session = (this.browserSessions ?? this.loggedInSessions).find(s => s.actor === actor);
    if (session) this.updateSession(session, true);
    const logoutEvent: GraffitiLogoutEvent = new CustomEvent("logout", { detail: { actor } });
    this.sessionEvents.dispatchEvent(logoutEvent);
  }

  async login(
    actor: string,
    attempt = this.loginAttempts.begin(),
    navigation: "assign" | "replace" = this.initialAuthorizationNavigation,
  ) {
    return this.startLogin(attempt, async () => ({ actor }), navigation);
  }

  async selectIdentity(action: "choose" | "create", endpoint: string, attempt: LoginAttempt) {
    return this.startLogin(
      attempt,
      () => this.services.accountProviders[action](endpoint),
      this.initialAuthorizationNavigation,
    );
  }

  private async startLogin(
    attempt: LoginAttempt,
    identify: () => ReturnType<AccountProviders["choose"]>,
    navigation: "assign" | "replace",
  ) {
    if (this.loginAttempts.current !== attempt || attempt.requestId || attempt.authorization ||
        this.pendingLogins.has(attempt)) return;
    this.pendingLogins.add(attempt);
    let actor: string | undefined;
    try {
      const result = await identify();
      if (this.loginAttempts.current !== attempt) return;
      if ("redirect" in result) {
        this.redirect(attempt, result, navigation);
      } else {
        actor = result.actor;
        await this.login_(actor, attempt, navigation);
      }
    } catch (error) {
      this.handleLoginError(attempt, error, actor);
    } finally {
      this.pendingLogins.delete(attempt);
    }
  }

  private async resumeLogin(attempt: LoginAttempt, requestId: string) {
    if (this.loginAttempts.current !== attempt) return;
    try {
      if (attempt.authorization) {
        const { servicesByAuthorization, tokens } = attempt.authorization;
        const [issuer] = servicesByAuthorization[tokens.length];
        const token = await this.services.authorizationIssuers.readCallback(requestId);
        await this.acceptToken(attempt, issuer, token);
      } else {
        const actor = await this.services.accountProviders.readCallback(requestId);
        this.loginAttempts.endRequest(attempt);
        await this.login(actor, attempt, "replace");
      }
    } catch (error) {
      this.handleLoginError(attempt, error, attempt.authorization?.actor);
    }
  }

  private handleLoginError(attempt: LoginAttempt, error: unknown, actor?: string) {
    if (this.loginAttempts.current !== attempt) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    this.loginAttempts.endRequest(attempt);
    attempt.authorization = undefined;
    if (this.onLoginError) {
      this.onLoginError(attempt, failure, actor);
    } else {
      this.loginAttempts.finish(attempt, {
        error: failure,
        session: actor ? { actor } : undefined,
      });
    }
  }

  protected async login_(
    actor: string,
    attempt: LoginAttempt,
    initialAuthorizationNavigation: "assign" | "replace",
  ) {
    // First look to see if we're already logged in
    const existingSession = this.loggedInSessions.find(
      (session) => session.actor === actor,
    );
    if (existingSession) {
      this.loginAttempts.finish(attempt, { session: { actor } });
      return;
    }

    const actorDocument = await this.services.dids.resolve(actor);

    const services = actorDocument.service;
    if (!services) {
      throw new Error(`No services found in actor document for ${actor}`);
    }

    const storageBucketService = services.find(
      (service) =>
        service.id === DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET &&
        service.type === DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET,
    );
    const personalInboxService = services.find(
      (service) =>
        service.id === DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX &&
        service.type === DID_SERVICE_TYPE_GRAFFITI_INBOX,
    );
    const sharedInboxServices = services.filter(
      (service) =>
        service.id.match(
          new RegExp(`^${DID_SERVICE_ID_GRAFFITI_SHARED_INBOX_PREFIX}\\d+$`),
        ) && service.type === DID_SERVICE_TYPE_GRAFFITI_INBOX,
    );

    if (
      !personalInboxService ||
      !storageBucketService ||
      sharedInboxServices.length === 0
    ) {
      throw new Error(
        `Required services not found in actor document for ${actor}`,
      );
    }

    // Massage the services into a list of endpoints with types
    const storageBucketEndpoint: string =
      serviceToEndpoint(storageBucketService);
    const personalInboxEndpoint: string =
      serviceToEndpoint(personalInboxService);
    const sharedInboxEndpoints: string[] =
      sharedInboxServices.map(serviceToEndpoint);
    const servicesWithTypes = [
      { endpoint: storageBucketEndpoint, type: "bucket" } as const,
      { endpoint: personalInboxEndpoint, type: "personal-inbox" } as const,
      ...sharedInboxEndpoints.map(
        (endpoint) =>
          ({
            endpoint,
            type: "shared-inbox",
          }) as const,
      ),
    ];

    // Fetch the authorization endpoints for each service
    const servicesWithAuthorizationEndpoints = await Promise.all(
      servicesWithTypes.map(async ({ endpoint, type }) => {
        const service = type === "bucket" ? this.services.storageBucket(endpoint)
          : type === "personal-inbox" ? this.services.inboxes.personal(endpoint)
          : this.services.inboxes.shared(endpoint);
        const authorizationEndpoint = await service.getAuthorizationEndpoint(endpoint);
        return { endpoint, authorizationEndpoint, type };
      }),
    );

    // Group the endpoints according to their authorization endpoints
    const servicesByAuthorizationMap: Map<
      string,
      {
        endpoint: string;
        type: "bucket" | "personal-inbox" | "shared-inbox";
      }[]
    > = new Map();
    servicesWithAuthorizationEndpoints.forEach(
      ({ authorizationEndpoint, endpoint, type }) => {
        if (!servicesByAuthorizationMap.has(authorizationEndpoint)) {
          servicesByAuthorizationMap.set(authorizationEndpoint, []);
        }
        servicesByAuthorizationMap
          .get(authorizationEndpoint)!
          .push({ endpoint, type });
      },
    );
    const servicesByAuthorization = [...servicesByAuthorizationMap.entries()];

    if (this.loginAttempts.current !== attempt) return;
    attempt.authorization = { actor, tokens: [], servicesByAuthorization };
    await this.authorizeNext(attempt, initialAuthorizationNavigation);
  }

  private redirect(attempt: LoginAttempt, { redirect, requestId }: Redirect, navigation: "assign" | "replace") {
    if (this.loginAttempts.current !== attempt) return;
    this.loginAttempts.saveRedirect(attempt, requestId);
    if (navigation === "assign") {
      // Back can restore this very document, including its pending login dialog.
      window.addEventListener("pageshow", event => {
        if (event.persisted) {
          this.loginAttempts.finish(attempt, { error: new Error("User cancelled login") });
        }
      }, { once: true });
    }
    window.location[navigation](redirect.href);
  }

  private async authorizeNext(attempt: LoginAttempt, navigation: "assign" | "replace") {
    const progress = attempt.authorization!;
    const [issuer, services] = progress.servicesByAuthorization[progress.tokens.length];
    const result = await this.services.authorizationIssuers.authorize(issuer, services.map(s => s.endpoint));
    if ("redirect" in result) {
      this.redirect(attempt, result, navigation);
    } else {
      await this.acceptToken(attempt, issuer, result.token);
    }
  }

  private async acceptToken(attempt: LoginAttempt, issuer: string, token: string) {
    if (this.loginAttempts.current !== attempt) {
      await this.services.authorizationIssuers.revoke(issuer, token);
      return;
    }
    this.loginAttempts.endRequest(attempt);
    const inProgressLogin = attempt.authorization!;
    const actor = inProgressLogin.actor;
    inProgressLogin.tokens.push(token);

    if (
      inProgressLogin.tokens.length ===
      inProgressLogin.servicesByAuthorization.length
    ) {
      // Build the completed session
      const services = inProgressLogin.servicesByAuthorization.flatMap(
        ([authorizationEndpoint, services], index) =>
          services.map((service) => ({
            token: inProgressLogin.tokens[index],
            serviceEndpoint: service.endpoint,
            authorizationEndpoint,
            type: service.type,
          })),
      );

      const session: StoredSession = {
        ...inProgressLogin,
        storageBucket: services.find((s) => s.type === "bucket")!,
        personalInbox: services.find((s) => s.type === "personal-inbox")!,
        sharedInboxes: services.filter((s) => s.type === "shared-inbox")!,
      };

      // A fresh authorization is a new login even when the actor is unchanged.
      this.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail: { actor } }));
      this.updateSession(session);

      this.loginAttempts.finish(attempt, { session: { actor } });
    } else {
      await this.authorizeNext(attempt, "replace");
    }
  }

  async logout(actor: string, options?: Parameters<Graffiti["logout"]>[1]) {
    let detail: GraffitiLogoutEvent["detail"] = { actor, state: options?.state };
    try {
      const sessions = this.loggedInSessions;
      const session = sessions.find(session => session.actor === actor);
      if (!session) throw new Error(`No session found for actor ${actor}`);

      this.updateSession(session, true);
      if (!session.tokens.length) throw new Error("No tokens found in session");

      // Revoke every provider even if one is offline; other sites hold copies of
      // these same tokens. Report failures, rather than claiming a global logout.
      let failure: unknown;
      for (let index = session.tokens.length - 1; index >= 0; index--) {
        const [authorizationEndpoint] = session.servicesByAuthorization[index];
        try {
          await this.services.authorizationIssuers.revoke(authorizationEndpoint, session.tokens[index]);
        } catch (error) {
          if (!(error instanceof GraffitiErrorUnauthorized)) failure ??= error;
        }
      }
      if (failure) throw failure;
    } catch (error) {
      detail = { ...detail, error: error instanceof Error ? error : new Error(String(error)) };
    }
    this.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail }));
  }

  protected get loggedInSessions(): StoredSession[] {
    if (typeof window === "undefined") return loggedInSessions_;
    const shared = readCookie(SESSION_STORAGE_KEY);
    if (!this.browserSessions) {
      this.browserSessions = parseSessions(shared ?? readSavedLogin(SESSION_STORAGE_KEY));
    } else if (shared !== undefined) {
      // Re-read accessible cookies on each operation, so another site's logout
      // takes effect locally. An empty list is authoritative, not a fallback.
      const current = parseSessions(shared);
      const removed = this.browserSessions.filter(s => !current.some(c => sameLogin(s, c)));
      if (removed.length) {
        // End replaced logins; do not switch an open instance to new credentials.
        this.browserSessions = this.browserSessions.filter(s => !removed.includes(s));
        writeSavedLogin(SESSION_STORAGE_KEY, JSON.stringify(current));
        for (const { actor } of removed) {
          this.sessionEvents.dispatchEvent(new CustomEvent("logout", { detail: { actor } }));
        }
      }
    }
    return this.browserSessions;
  }
  private updateSession(session: StoredSession, remove = false) {
    const update = (sessions: StoredSession[]) => remove
      ? sessions.filter(s => !sameLogin(s, session))
      : [...sessions.filter(s => s.actor !== session.actor), session];
    if (typeof window === "undefined") {
      loggedInSessions_ = update(loggedInSessions_);
      return;
    }
    this.browserSessions = update(this.browserSessions ?? this.loggedInSessions);
    // Read each store afresh. An old tab may remove its own revoked token, but
    // must not erase a newer login or another account saved by a different tab.
    const shared = readCookie(SESSION_STORAGE_KEY);
    if (shared !== undefined || !remove) {
      writeCookie(SESSION_STORAGE_KEY, JSON.stringify(update(parseSessions(shared))));
    }
    const saved = readSavedLogin(SESSION_STORAGE_KEY);
    writeSavedLogin(SESSION_STORAGE_KEY, JSON.stringify(update(parseSessions(saved))));
  }

  resolveSession(session: GraffitiSession): StoredSession {
    const wasKnown = this.browserSessions?.some(s => s.actor === session.actor);
    const resolvedSession = this.loggedInSessions.find(
      (s) => s.actor === session.actor,
    );
    if (!resolvedSession) {
      // Reading the shared cookie already announced a lost, known login.
      if (!wasKnown) this.forget(session.actor);
      throw new Error("Not logged in");
    }
    return resolvedSession;
  }
}
let loggedInSessions_: StoredSession[] = [];

const SESSION_STORAGE_KEY = "graffiti-sessions-logged-in";
const ServiceSessionSchema = object({
  token: string(),
  serviceEndpoint: url(),
  authorizationEndpoint: url(),
});

const StoredSessionSchema = extend(AuthorizationProgressSchema, {
  storageBucket: ServiceSessionSchema,
  personalInbox: ServiceSessionSchema,
  sharedInboxes: array(ServiceSessionSchema),
});

type StoredSession = infer_<typeof StoredSessionSchema>;

function parseSessions(data?: string): StoredSession[] {
  try { return array(StoredSessionSchema).parse(JSON.parse(data ?? "[]")); }
  catch { return []; }
}

function sameLogin(a?: StoredSession, b?: StoredSession) {
  return !!a && !!b && a.actor === b.actor &&
    JSON.stringify([a.servicesByAuthorization, a.tokens]) === JSON.stringify([b.servicesByAuthorization, b.tokens]);
}

function serviceToEndpoint(service: Service): string {
  if (typeof service.serviceEndpoint === "string")
    return service.serviceEndpoint;
  throw new Error(`Service endpoint for ${service.id} is not a string`);
}
