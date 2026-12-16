import type { GraffitiLogoutEvent, GraffitiSession } from "@graffiti-garden/api";
import {
  readCookie,
  readSavedLogin,
  writeSavedLogin,
  writeCookie,
} from "./browser-storage.js";
import { type infer as infer_, extend, array, string, object, url } from "zod/mini";
import { AuthorizationProgressSchema } from "./login-attempt.js";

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

export type StoredSession = infer_<typeof StoredSessionSchema>;

function parseSessions(data?: string): StoredSession[] {
  try {
    return array(StoredSessionSchema).parse(JSON.parse(data ?? "[]"));
  } catch {
    return [];
  }
}

const SESSION_STORAGE_KEY = "graffiti-sessions-logged-in";

function sameLogin(a?: StoredSession, b?: StoredSession) {
  if (!a || !b || a.actor !== b.actor) return false;
  // Tokens correspond to issuers by position. Compare the endpoint and role
  // explicitly so parsing a saved grant cannot change its identity.
  const grants = (session: StoredSession) =>
    JSON.stringify([
      session.tokens,
      session.servicesByAuthorization.map(([issuer, services]) => [
        issuer,
        services.map(({ endpoint, type }) => [endpoint, type]),
      ]),
    ]);
  return grants(a) === grants(b);
}

let nodeSessions: StoredSession[] = [];

/** Persists grants and observes sign-outs shared with other tabs and applications. */
export class SessionStore {
  // Cookies may end these logins, but cannot silently replace this instance's credentials.
  private browserSessions?: StoredSession[];

  constructor(private readonly sessionEvents: EventTarget) {}

  private get loggedInSessions(): StoredSession[] {
    if (typeof window === "undefined") return nodeSessions;
    const shared = readCookie(SESSION_STORAGE_KEY);
    if (!this.browserSessions) {
      this.browserSessions = parseSessions(
        shared ?? readSavedLogin(SESSION_STORAGE_KEY),
      );
    } else if (shared !== undefined) {
      // Re-read accessible cookies on each operation, so another site's logout
      // takes effect locally. An empty list is authoritative, not a fallback.
      const current = parseSessions(shared);
      const removed = this.browserSessions.filter(
        (s) => !current.some((c) => sameLogin(s, c)),
      );
      if (removed.length) {
        // End replaced logins; do not switch an open instance to new credentials.
        this.browserSessions = this.browserSessions.filter((s) => !removed.includes(s));
        writeSavedLogin(SESSION_STORAGE_KEY, JSON.stringify(current));
        for (const { actor } of removed) {
          this.sessionEvents.dispatchEvent(
            new CustomEvent("logout", { detail: { actor } }),
          );
        }
      }
    }
    return this.browserSessions;
  }

  restore() {
    // Announce changed logins before restoring identity. Wrappers can then
    // discard state belonging to the previous login, even for the same actor.
    const previous = parseSessions(readSavedLogin(SESSION_STORAGE_KEY));
    const current = this.loggedInSessions;
    if (typeof window !== "undefined") {
      for (const actor of new Set([...previous, ...current].map((s) => s.actor))) {
        if (
          !sameLogin(
            previous.find((s) => s.actor === actor),
            current.find((s) => s.actor === actor),
          )
        ) {
          this.sessionEvents.dispatchEvent(
            new CustomEvent("logout", { detail: { actor } }),
          );
        }
      }
      // Save a copy for the next load, when shared cookies may be unavailable.
      writeSavedLogin(SESSION_STORAGE_KEY, JSON.stringify(current));
    }
    return current;
  }

  find(actor: string) {
    return this.loggedInSessions.find((session) => session.actor === actor);
  }

  private updateSession(session: StoredSession, remove = false) {
    const update = (sessions: StoredSession[]) =>
      remove
        ? sessions.filter((s) => !sameLogin(s, session))
        : [...sessions.filter((s) => s.actor !== session.actor), session];
    if (typeof window === "undefined") {
      nodeSessions = update(nodeSessions);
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

  save(session: StoredSession) {
    this.updateSession(session);
  }

  remove(session: StoredSession) {
    this.updateSession(session, true);
  }

  /** Forget a rejected credential locally; the server already considers it invalid. */
  forget(actor: string) {
    // The rejected request used this instance's credentials, not a newer copy
    // that another tab may have written in the meantime.
    const session = (this.browserSessions ?? this.loggedInSessions).find(
      (s) => s.actor === actor,
    );
    if (session) this.remove(session);
    const logoutEvent: GraffitiLogoutEvent = new CustomEvent("logout", {
      detail: { actor },
    });
    this.sessionEvents.dispatchEvent(logoutEvent);
  }

  resolveSession(session: GraffitiSession): StoredSession {
    const wasKnown = this.browserSessions?.some((s) => s.actor === session.actor);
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
