import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraffitiLoginEvent, GraffitiLogoutEvent, GraffitiSessionInitializedEvent } from "@graffiti-garden/api";
import { Authorization } from "../../1-services/1-authorization";
import { Inboxes } from "../../1-services/4-inboxes";
import { generateInboxCredential } from "../../1-services/personal-inbox-auth";
import { GraffitiErrorUnauthorized } from "../../1-services/utilities";
import { Sessions } from "./sessions";
import { LOGIN_ATTEMPT_PARAM, type LoginAttempt } from "./login-attempt";
import { GraffitiDecentralized } from "../5-graffiti";
import * as browserStorage from "./browser-storage";
import * as modal from "@graffiti-garden/modal";

export function sessionTests() {
  describe("Sessions", () => {
    let personalEndpoint: string;
    beforeAll(async () => {
      personalEndpoint = "https://provider.example/i/" + (await generateInboxCredential()).serviceId;
    });
    const mocks = {
      cookies: new Map<string, string>(),
      partitioned: new Map<string, string>(),
      cookieWrites: [] as string[],
      close: vi.fn(),
      cancel: undefined as (() => void) | undefined,
    };

    function storage() {
      const values = new Map<string, string>();
      return {
        get length() { return values.size; },
        key: (i: number) => [...values.keys()][i] ?? null,
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
        removeItem: (key: string) => { values.delete(key); },
      };
    }

    beforeEach(() => {
      mocks.cookies.clear();
      mocks.partitioned.clear();
      mocks.cookieWrites = [];
      mocks.close.mockClear();
      mocks.cancel = undefined;
      vi.spyOn(browserStorage, "readCookie").mockImplementation(key => mocks.cookies.get(key));
      vi.spyOn(browserStorage, "writeCookie").mockImplementation((key, value) => { mocks.cookies.set(key, value); });
      vi.spyOn(modal, "GraffitiModal").mockImplementation(class {
        close = mocks.close;
        constructor(options: { onManualClose: () => void }) { mocks.cancel = options.onManualClose; }
      } as any);
      vi.stubGlobal("alert", vi.fn());
      vi.stubGlobal("window", {
        sessionStorage: storage(), localStorage: storage(),
        location: new URL("https://app.example/"), history: { replaceState: vi.fn() },
      });
      vi.stubGlobal("document", {
        get cookie() { return [...mocks.partitioned].map(([key, value]) => `${key}=${value}`).join("; "); },
        set cookie(value: string) {
          mocks.cookieWrites.push(value);
          const [pair] = value.split(";");
          const index = pair.indexOf("=");
          if (value.length <= 4096) mocks.partitioned.set(pair.slice(0, index), pair.slice(index + 1));
        },
      });
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    class Probe extends GraffitiDecentralized {
      shown: { attempt: LoginAttempt; handle?: string }[] = [];
      get manager() { return this.sessions; }
      get didService() { return this.dids; }
      get bucketService() { return this.storageBuckets; }
      get history() { return this.inboxHistory; }
      protected override async login_(attempt: LoginAttempt, handle?: string) {
        this.shown.push({ attempt, handle });
      }
    }

    it("rejects an overlapping login without replacing the first attempt", async () => {
      const graffiti = new Probe();
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(graffiti, "actorToHandle").mockImplementation(async () => { await waiting; return "alice"; });
      const events: GraffitiLoginEvent["detail"][] = [];
      graffiti.sessionEvents.addEventListener("login", event => events.push((event as GraffitiLoginEvent).detail));
      const first = graffiti.login({ actor: "did:example:alice", state: "first" });
      await graffiti.login({ state: "second" });
      release();
      await first;
      expect(events).toEqual([{ error: expect.any(Error), state: "second" }]);
      expect(graffiti.shown.map(({ attempt }) => attempt.state)).toEqual(["first"]);
      mocks.cancel!();
      expect(events[1]).toMatchObject({ error: expect.any(Error), state: "first" });
    });

    it("keeps the request through a recoverable failure and does not close on restoration", async () => {
      const graffiti = new Probe();
      vi.spyOn(graffiti, "actorToHandle").mockResolvedValue("alice");
      vi.spyOn(graffiti.didService, "resolve").mockRejectedValue(new Error("Try again"));
      await graffiti.login({ state: "retry" });
      const attempt = graffiti.manager.loginAttempts.current!;
      const events: GraffitiLoginEvent["detail"][] = [];
      graffiti.sessionEvents.addEventListener("login", event => events.push((event as GraffitiLoginEvent).detail));
      await graffiti.manager.login("did:example:alice", attempt);
      await vi.waitFor(() => expect(graffiti.shown).toHaveLength(2));
      expect(graffiti.shown[1].attempt).toBe(attempt);
      expect(events).toEqual([]);
      graffiti.sessionEvents.dispatchEvent(new CustomEvent("login", { detail: { session: { actor: "did:example:other" } } }));
      expect(mocks.close).not.toHaveBeenCalled();
      graffiti.manager.loginAttempts.finish(attempt, { session: { actor: "did:example:alice" } });
      expect(events.at(-1)).toEqual({ session: { actor: "did:example:alice" }, state: "retry" });
      expect(mocks.close).toHaveBeenCalledOnce();
    });

    it("does not reopen a cancelled attempt after actor resolution finishes", async () => {
      const graffiti = new Probe();
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(graffiti, "actorToHandle").mockImplementation(async () => { await waiting; return "alice"; });
      const login = graffiti.login({ actor: "did:example:alice", state: "cancel" });
      mocks.cancel!();
      release();
      await login;
      expect(graffiti.shown).toEqual([]);
    });

    function sessionFixture(completingLoginId?: string, initializationError?: Error) {
      const authorization = {
        eventTarget: new EventTarget(), login: vi.fn(), logout: vi.fn(), endLogin: vi.fn(), completingLoginId,
      };
      const inboxes = new Inboxes();
      vi.spyOn(inboxes, "getAuthorizationEndpoint").mockResolvedValue("oauth2:https://provider.example");
      const sessions = new Sessions({
        authorization: authorization as unknown as Authorization,
        dids: { resolve: async () => ({ service: [
          { id: "#graffitiStorageBucket", type: "GraffitiStorageBucket", serviceEndpoint: "https://provider.example/bucket" },
          { id: "#graffitiPersonalInbox", type: "GraffitiInbox", serviceEndpoint: personalEndpoint },
          { id: "#graffitiSharedInbox_0", type: "GraffitiInbox", serviceEndpoint: "https://provider.example/shared" },
        ] }) } as any,
        storageBuckets: { getAuthorizationEndpoint: async () => "oauth2:https://provider.example" } as any,
        inboxes,
      });
      const events: GraffitiLoginEvent["detail"][] = [];
      sessions.sessionEvents.addEventListener("login", event => events.push((event as GraffitiLoginEvent).detail));
      const ready = new Promise<GraffitiSessionInitializedEvent["detail"]>(resolve => sessions.sessionEvents.addEventListener("initialized", event => resolve((event as GraffitiSessionInitializedEvent).detail), { once: true }));
      authorization.eventTarget.dispatchEvent(new CustomEvent("initialized", {
        detail: initializationError ? { error: initializationError } : undefined,
      }));
      return { sessions, authorization, events, ready };
    }

    it("restores sessions without accessing redirect storage on an ordinary load", async () => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("login");
      await first.sessions.login("did:example:alice", attempt);
      first.authorization.eventTarget.dispatchEvent(new CustomEvent("login", {
        detail: { loginId: attempt.id, token: "token" },
      }));
      // Ordinary restoration must not depend on either pending-login store.
      for (const name of ["sessionStorage", "localStorage"]) {
        Object.defineProperty(window, name, {
          configurable: true,
          get() { throw new Error("Ordinary restoration must not access pending-login storage"); },
        });
      }
      const graffiti = new Probe();
      vi.spyOn(graffiti, "actorToHandle").mockResolvedValue("alice");
      const events: GraffitiLoginEvent["detail"][] = [];
      graffiti.sessionEvents.addEventListener("login", event => events.push((event as GraffitiLoginEvent).detail));
      await new Promise<void>(resolve => graffiti.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }));
      expect(events).toEqual([{ session: { actor: "did:example:alice" } }]);
      expect(graffiti.manager.loginAttempts.current).toBeUndefined();
      expect(window.history.replaceState).not.toHaveBeenCalled();
    });

    async function savedLogin() {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin();
      await first.sessions.login("did:example:alice", attempt);
      first.authorization.eventTarget.dispatchEvent(new CustomEvent("login", {
        detail: { loginId: attempt.id, token: "saved-token" },
      }));
      return first;
    }

    it("restores a saved login without cookies or network access", async () => {
      await savedLogin();
      mocks.cookies.clear(); // Safari after a refresh, before storage access.
      const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
      const restored = sessionFixture();
      const logout = vi.fn();
      restored.sessions.sessionEvents.addEventListener("logout", logout);
      await restored.ready;
      expect(network).not.toHaveBeenCalled();
      expect(restored.sessions.resolveSession({ actor: "did:example:alice" }).tokens).toEqual(["saved-token"]);
      expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
      expect(logout).not.toHaveBeenCalled();
    });

    it.each([true, false])("restores after Safari loses localStorage without ending the same login (shared cookies: %s)", async shared => {
      await savedLogin();
      const key = "graffiti-sessions-logged-in";
      window.localStorage.removeItem(key);
      if (!shared) mocks.cookies.clear();
      const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
      const restored = sessionFixture();
      const logout = vi.fn();
      restored.sessions.sessionEvents.addEventListener("logout", logout);
      await restored.ready;

      expect(restored.sessions.resolveSession({ actor: "did:example:alice" }).tokens).toEqual(["saved-token"]);
      expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
      // A spurious logout here would erase the guard's restored site approval.
      expect(logout).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(mocks.cookieWrites.at(-1)).toMatch(/; secure; partitioned$/i);
      expect(mocks.cookieWrites.at(-1)).toMatch(/; sameSite=none;/i);
    });

    it("does not restore a partitioned login after explicit logout and localStorage loss", async () => {
      const current = await savedLogin();
      mocks.cookies.clear();
      await current.sessions.logout("did:example:alice");
      window.localStorage.removeItem("graffiti-sessions-logged-in");
      const restored = sessionFixture();
      await restored.ready;
      expect(restored.events).toEqual([]);
      expect(current.authorization.logout).toHaveBeenCalledOnce();
    });

    it("falls back locally for an oversized replacement instead of restoring the old cookie", async () => {
      await savedLogin();
      const key = "graffiti-sessions-logged-in";
      const replacement = mocks.cookies.get(key)!.replaceAll("saved-token", "x".repeat(4000));
      mocks.cookies.set(key, replacement);
      const current = sessionFixture();
      await current.ready;
      expect(current.sessions.resolveSession({ actor: "did:example:alice" }).tokens).toEqual(["x".repeat(4000)]);
      expect(mocks.partitioned.get(key + "-partitioned")).toBe("");
      mocks.cookies.clear();
      window.localStorage.removeItem(key);
      const restored = sessionFixture();
      await restored.ready;
      expect(restored.events).toEqual([]);
    });

    it("ends the old login before importing different credentials for the same actor", async () => {
      await savedLogin();
      const cookie = mocks.cookies.get("graffiti-sessions-logged-in")!;
      mocks.cookies.set("graffiti-sessions-logged-in", cookie.replaceAll("saved-token", "new-token"));
      const restored = sessionFixture();
      const order: string[] = [];
      for (const type of ["login", "logout"]) {
        restored.sessions.sessionEvents.addEventListener(type, () => order.push(type));
      }
      await restored.ready;
      expect(order).toEqual(["logout", "login"]);
      expect(restored.sessions.resolveSession({ actor: "did:example:alice" }).tokens).toEqual(["new-token"]);
    });

    it("honors shared-cookie logout before making a request and clears the local fallback", async () => {
      await savedLogin();
      const graffiti = new Probe();
      vi.spyOn(graffiti, "actorToHandle").mockResolvedValue("alice");
      await new Promise<void>(resolve => graffiti.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }));
      const put = vi.spyOn(graffiti.bucketService, "put").mockRejectedValue(new Error("Should not reach the server"));
      const logout = vi.fn();
      graffiti.sessionEvents.addEventListener("logout", logout);
      // Another embedding site changes the shared cookie, not this site's storage.
      const key = "graffiti-sessions-logged-in";
      mocks.cookies.set(key, "[]");

      await expect(graffiti.post({ value: {}, channels: [] }, { actor: "did:example:alice" })).rejects.toThrow("Not logged in");
      expect(put).not.toHaveBeenCalled();
      expect(logout).toHaveBeenCalledOnce();
      expect(logout.mock.calls[0][0].detail).toEqual({ actor: "did:example:alice" });
      expect(window.localStorage.getItem(key)).toBe("[]");
      mocks.cookies.clear(); // Losing cookie access must not resurrect the copy.
      const nextLoad = sessionFixture();
      await nextLoad.ready;
      expect(nextLoad.events).toEqual([]);
    });

    it("preserves other accounts when a shared cookie logs out one account", async () => {
      await savedLogin();
      const key = "graffiti-sessions-logged-in";
      const [alice] = JSON.parse(mocks.cookies.get(key)!);
      const bob = { ...alice, actor: "did:example:bob" };
      mocks.cookies.set(key, JSON.stringify([alice, bob]));
      const current = sessionFixture();
      await current.ready;
      mocks.cookies.set(key, JSON.stringify([bob]));

      expect(() => current.sessions.resolveSession({ actor: alice.actor })).toThrow("Not logged in");
      expect(current.sessions.resolveSession({ actor: bob.actor }).actor).toBe(bob.actor);
      mocks.cookies.clear();
      const nextLoad = sessionFixture();
      await nextLoad.ready;
      expect(nextLoad.events).toEqual([{ session: { actor: bob.actor } }]);
    });

    it("does not adopt a replacement login under an open page's existing approval", async () => {
      const current = await savedLogin();
      const key = "graffiti-sessions-logged-in";
      const replacement = mocks.cookies.get(key)!.replaceAll("saved-token", "replacement-token");
      const logout = vi.fn();
      current.sessions.sessionEvents.addEventListener("logout", logout);
      mocks.cookies.set(key, replacement);

      expect(() => current.sessions.resolveSession({ actor: "did:example:alice" })).toThrow("Not logged in");
      expect(logout).toHaveBeenCalledOnce();
      expect(logout.mock.calls[0][0].detail).toEqual({ actor: "did:example:alice" });
      expect(mocks.cookies.get(key)).toBe(replacement);
      const nextLoad = sessionFixture();
      await nextLoad.ready;
      expect(nextLoad.sessions.resolveSession({ actor: "did:example:alice" }).tokens).toEqual(["replacement-token"]);
    });

    it.each([true, false])("clears a restored login only when an operation reports unauthorized (unauthorized: %s)", async unauthorized => {
      await savedLogin();
      mocks.cookies.clear();
      const graffiti = new Probe();
      vi.spyOn(graffiti, "actorToHandle").mockResolvedValue("alice");
      await new Promise<void>(resolve => graffiti.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }));
      const failure = unauthorized ? new GraffitiErrorUnauthorized("Revoked") : new Error("Offline");
      vi.spyOn(graffiti.bucketService, "put").mockRejectedValue(failure);
      const revoke = vi.spyOn(Authorization.prototype, "logout");
      const logout = vi.fn();
      graffiti.sessionEvents.addEventListener("logout", logout);

      await expect(graffiti.post({ value: {}, channels: [] }, { actor: "did:example:alice" })).rejects.toBe(failure);
      expect(revoke).not.toHaveBeenCalled(); // No extra request to revoke an invalid token.
      expect(logout).toHaveBeenCalledTimes(unauthorized ? 1 : 0);
      if (unauthorized) expect(logout.mock.calls[0][0].detail).toEqual({ actor: "did:example:alice" });
      const nextLoad = sessionFixture();
      await nextLoad.ready;
      expect(nextLoad.events).toEqual(unauthorized ? [] : [{ session: { actor: "did:example:alice" } }]);
    });

    it.each(["get", "getMedia"] as const)("forgets the session inside read options when %s is unauthorized", async method => {
      await savedLogin();
      const graffiti = new Probe();
      vi.spyOn(graffiti, "actorToHandle").mockResolvedValue("alice");
      await new Promise<void>(resolve => graffiti.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }));
      const failure = new GraffitiErrorUnauthorized("Expired token");
      vi.spyOn(graffiti.history, "query").mockImplementation(async function* () { throw failure; });
      const logout = vi.fn();
      graffiti.sessionEvents.addEventListener("logout", logout);
      await expect(graffiti[method]("graffiti:missing", {}, { session: { actor: "did:example:alice" }, refresh: true }))
        .rejects.toBe(failure);
      expect(logout.mock.calls.map(([event]) => event.detail)).toEqual([{ actor: "did:example:alice" }]);
      const restored = sessionFixture();
      await restored.ready;
      expect(restored.events).toEqual([]);
    });

    it("announces an invalid session before yielding a discovery error", async () => {
      await savedLogin();
      const graffiti = new Probe();
      vi.spyOn(graffiti, "actorToHandle").mockResolvedValue("alice");
      await new Promise<void>(resolve => graffiti.sessionEvents.addEventListener("initialized", () => resolve(), { once: true }));
      const failure = new GraffitiErrorUnauthorized("Expired token");
      vi.spyOn(graffiti.history, "query").mockImplementation(async function* () { throw failure; });
      const logout = vi.fn();
      graffiti.sessionEvents.addEventListener("logout", logout);
      const stream = graffiti.discover(["session-test"], {}, { session: { actor: "did:example:alice" } });
      try {
        expect(await stream.next()).toMatchObject({ done: false, value: { error: failure } });
        // Consumers may stop at this error without asking for another result.
        expect(logout.mock.calls.map(([event]) => event.detail)).toEqual([{ actor: "did:example:alice" }]);
      } finally { await stream.return({ cursor: "" }); }
    });

    it("does not erase a newer login when an old tab discovers its token was revoked", async () => {
      const old = await savedLogin();
      const key = "graffiti-sessions-logged-in";
      const replacement = mocks.cookies.get(key)!.replaceAll("saved-token", "replacement-token");
      // A different tab has logged in again before this tab notices revocation.
      mocks.cookies.set(key, replacement);
      window.localStorage.setItem(key, replacement);
      const logout = vi.fn();
      old.sessions.sessionEvents.addEventListener("logout", logout);
      old.sessions.forget("did:example:alice");
      expect(logout).toHaveBeenCalledOnce();
      expect(old.authorization.logout).not.toHaveBeenCalled();
      const restored = sessionFixture();
      await restored.ready;
      expect(restored.sessions.resolveSession({ actor: "did:example:alice" }).tokens).toEqual(["replacement-token"]);
      expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
    });

    it("resumes authorization with its request after reload, then restores without it", async () => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("redirect");
      await first.sessions.login("did:example:alice", attempt);
      expect(first.authorization.login.mock.calls[0][1]).toBe(attempt.id);
      expect(window.localStorage.getItem("graffiti-login-in-progress")).toBeNull();
      const resumed = sessionFixture(attempt.id);
      resumed.authorization.eventTarget.dispatchEvent(new CustomEvent("login", {
        detail: { loginId: attempt.id, token: "token" },
      }));
      await resumed.ready;
      expect(resumed.events.filter(e => e.state)).toEqual([
        { session: { actor: "did:example:alice" }, state: "redirect" },
      ]);
      expect(window.localStorage.getItem(`graffiti-pending-attempt:${attempt.id}`)).toBeNull();
      const restored = sessionFixture();
      await restored.ready;
      expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
      await restored.sessions.login("did:example:alice", restored.sessions.loginAttempts.begin("cached"));
      expect(restored.events.at(-1)?.state).toBe("cached");
    });

    it("carries the attempt through account creation before an actor is known", async () => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("create");
      first.sessions.loginAttempts.save(attempt);
      window.location = new URL(first.sessions.loginAttempts.returnUrl(attempt)) as any;
      (window.location as unknown as URL).searchParams.set("actor", "did:example:alice");
      const resumed = sessionFixture();
      await resumed.ready;
      expect(resumed.sessions.loginAttempts.current?.state).toBe("create");
      expect(resumed.authorization.login.mock.calls[0][1]).toBe(attempt.id);
    });

    it.each([false, true])("handles failed account-return initialization without leaving an active attempt (restored=%s)", async restored => {
      let saved: LoginAttempt | undefined;
      if (restored) {
        const first = sessionFixture();
        await first.ready;
        saved = first.sessions.loginAttempts.begin("create");
        first.sessions.loginAttempts.save(saved);
        window.location = new URL(first.sessions.loginAttempts.returnUrl(saved)) as any;
      }
      (window.location as unknown as URL).searchParams.set("actor", "did:example:alice");
      const error = new Error("Login could not be restored");
      const failed = sessionFixture(undefined, error);
      // An unidentified return must not create an attempt while initialization is pending.
      if (!restored) expect(failed.sessions.loginAttempts.current).toBeUndefined();
      expect(await failed.ready).toEqual({ error });
      expect(failed.authorization.login).not.toHaveBeenCalled();
      expect(failed.events).toEqual(restored ? [{ error, state: "create" }] : []);
      expect(failed.sessions.loginAttempts.current).toBeUndefined();
      expect(failed.authorization.endLogin.mock.calls).toEqual(saved ? [[saved.id]] : []);
      if (saved) expect(window.localStorage.getItem(`graffiti-pending-attempt:${saved.id}`)).toBeNull();
      expect(failed.sessions.loginAttempts.begin("fresh").state).toBe("fresh");
    });

    it("reports missing account-creation state instead of beginning an unrelated login", async () => {
      window.location = new URL(`https://app.example/?actor=did%3Aexample%3Aalice&${LOGIN_ATTEMPT_PARAM}=missing`) as any;
      const resumed = sessionFixture();
      const detail = await resumed.ready;
      expect(detail?.error?.message).toContain("missing login attempt");
      expect(resumed.authorization.login).not.toHaveBeenCalled();
      expect(resumed.events).toEqual([]);
      expect(resumed.sessions.loginAttempts.current).toBeUndefined();
    });

    it("ignores a late authorization callback for a cancelled attempt with the same actor", async () => {
      const { sessions, authorization, events, ready } = sessionFixture();
      await ready;
      const first = sessions.loginAttempts.begin("old");
      await sessions.login("did:example:alice", first);
      sessions.loginAttempts.finish(first, { error: new Error("Cancelled") });
      expect(authorization.endLogin.mock.calls).toEqual([[first.id]]);
      const second = sessions.loginAttempts.begin("new");
      await sessions.login("did:example:alice", second);
      authorization.eventTarget.dispatchEvent(new CustomEvent("login", { detail: { loginId: first.id, token: "old-token" } }));
      expect(events).toHaveLength(1);
      authorization.eventTarget.dispatchEvent(new CustomEvent("login", { detail: { loginId: second.id, token: "new-token" } }));
      expect(events.at(-1)).toEqual({ session: { actor: "did:example:alice" }, state: "new" });
      expect(authorization.endLogin.mock.calls).toEqual([[first.id], [second.id]]);
    });

    it("keeps independent pending login attempts in separate tabs", async () => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("tab-one");
      first.sessions.loginAttempts.save(attempt);
      Object.assign(window, { sessionStorage: storage() });
      const second = sessionFixture();
      await second.ready;
      const secondAttempt = second.sessions.loginAttempts.begin("tab-two");
      second.sessions.loginAttempts.save(secondAttempt);
      const resumed = sessionFixture(attempt.id);
      await resumed.ready;
      expect(resumed.sessions.loginAttempts.current?.state).toBe("tab-one");
      const other = sessionFixture(secondAttempt.id);
      await other.ready;
      expect(other.sessions.loginAttempts.current?.state).toBe("tab-two");
    });

    it.each(["", "?actor="])("does not resume an abandoned attempt on an ordinary visit (%s)", async search => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("abandoned");
      await first.sessions.login("did:example:alice", attempt);
      window.location = new URL(`https://app.example/${search}`) as any;
      const next = sessionFixture();
      await next.ready;
      expect(next.sessions.loginAttempts.current).toBeUndefined();
      expect(next.authorization.endLogin).not.toHaveBeenCalled();
      expect(next.events).toEqual([]);
      expect(next.sessions.loginAttempts.begin("fresh").state).toBe("fresh");
      expect(window.localStorage.getItem(`graffiti-pending-attempt:${attempt.id}`)).not.toBeNull();
    });

    it.each([undefined, 0, 1])("keeps logout correlation through multiple providers (failed step=%s)", async failedStep => {
      const { sessions, authorization, ready } = sessionFixture();
      await ready;
      const actor = "did:example:alice";
      const attempt = sessions.loginAttempts.begin("login-request");
      await sessions.login(actor, attempt);
      authorization.eventTarget.dispatchEvent(new CustomEvent("login", {
        detail: { loginId: attempt.id, token: "first-token" },
      }));
      const stored = sessions.resolveSession({ actor });
      stored.tokens.push("second-token");
      stored.servicesByAuthorization.push(["oauth2:https://second.example", []]);
      mocks.cookies.set("graffiti-sessions-logged-in", JSON.stringify([stored]));
      const events: GraffitiLogoutEvent["detail"][] = [];
      sessions.sessionEvents.addEventListener("logout", event => events.push((event as GraffitiLogoutEvent).detail));

      authorization.logout.mockImplementation(async () => {
        if (authorization.logout.mock.calls.length - 1 === failedStep) throw new Error("Revocation failed");
      });
      await sessions.logout(actor, { state: "logout-request" });
      expect(authorization.logout.mock.calls).toEqual([
        ["oauth2:https://second.example", "second-token"],
        ["oauth2:https://provider.example", "first-token"],
      ]);
      expect(events).toEqual([{
        actor, state: "logout-request", ...(failedStep === undefined ? {} : { error: expect.any(Error) }),
      }]);
      expect(() => sessions.resolveSession({ actor })).toThrow("Not logged in");
      expect(events.at(-1)).toEqual({ actor });
    });

    it("returns the public logout state when the session is missing", async () => {
      const graffiti = new Probe();
      const events: GraffitiLogoutEvent["detail"][] = [];
      graffiti.sessionEvents.addEventListener("logout", event => events.push((event as GraffitiLogoutEvent).detail));
      await graffiti.logout({ actor: "did:example:missing" }, { state: "missing-request" });
      expect(events).toEqual([{
        actor: "did:example:missing", state: "missing-request", error: expect.any(Error),
      }]);
    });

    it("reports a malformed account return without blocking a fresh login", async () => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("create");
      first.sessions.loginAttempts.save(attempt);
      window.location = new URL(`https://app.example/?actor=%25&${LOGIN_ATTEMPT_PARAM}=${attempt.id}`) as any;
      const resumed = sessionFixture();
      await resumed.ready;
      expect(resumed.events).toEqual([{ error: expect.any(URIError), state: "create" }]);
      expect(resumed.sessions.loginAttempts.begin("fresh").state).toBe("fresh");
      expect(window.localStorage.getItem(`graffiti-pending-attempt:${attempt.id}`)).toBeNull();
    });

    it("keeps simultaneous logouts independent", async () => {
      const { sessions, authorization, ready } = sessionFixture();
      await ready;
      const actors = ["did:example:alice", "did:example:bob"];
      for (const actor of actors) {
        const attempt = sessions.loginAttempts.begin();
        await sessions.login(actor, attempt);
        authorization.eventTarget.dispatchEvent(new CustomEvent("login", {
          detail: { loginId: attempt.id, token: actor + "-token" },
        }));
      }
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      authorization.logout.mockImplementation(async () => { await waiting; });
      const events: GraffitiLogoutEvent["detail"][] = [];
      sessions.sessionEvents.addEventListener("logout", event => events.push((event as GraffitiLogoutEvent).detail));
      const pending = actors.map((actor, index) => sessions.logout(actor, { state: `logout-${index}` }));
      expect(authorization.logout.mock.calls).toEqual(actors.map(actor => [
        "oauth2:https://provider.example", actor + "-token",
      ]));
      expect(events).toEqual([]);
      release();
      await Promise.all(pending);
      expect(events).toEqual(actors.map((actor, index) => ({ actor, state: `logout-${index}` })));
    });
  });
}
