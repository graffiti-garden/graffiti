import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GraffitiLoginEvent,
  GraffitiLogoutEvent,
  GraffitiSessionInitializedEvent,
} from "@graffiti-garden/api";
import {
  GraffitiErrorUnauthorized,
  type AuthorizationIssuers as AuthorizationIssuersAPI,
  type AccountProviders,
} from "../../../../1-services/index.js";
import { Sessions } from "../../../src/accounts/sessions/index.js";
import type { LoginAttempt } from "../../../src/accounts/sessions/login-attempt.js";
import { Protocol as GraffitiDecentralized } from "../../../index.js";
import * as browserStorage from "../../../src/accounts/sessions/browser-storage.js";
import * as modal from "@graffiti-garden/modal";

describe("Sessions", () => {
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
      get length() {
        return values.size;
      },
      key: (i: number) => [...values.keys()][i] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    };
  }

  beforeEach(() => {
    mocks.cookies.clear();
    mocks.partitioned.clear();
    mocks.cookieWrites = [];
    mocks.close.mockClear();
    mocks.cancel = undefined;
    vi.spyOn(browserStorage, "readCookie").mockImplementation((key) =>
      mocks.cookies.get(key),
    );
    vi.spyOn(browserStorage, "writeCookie").mockImplementation((key, value) => {
      mocks.cookies.set(key, value);
    });
    vi.spyOn(modal, "GraffitiModal").mockImplementation(
      class {
        close = mocks.close;
        constructor(options: { onManualClose: () => void }) {
          mocks.cancel = options.onManualClose;
        }
      } as unknown as typeof modal.GraffitiModal,
    );
    const windowEvents = new EventTarget();
    vi.stubGlobal("window", {
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      dispatchEvent: windowEvents.dispatchEvent.bind(windowEvents),
      sessionStorage: storage(),
      localStorage: storage(),
      location: Object.assign(new URL("https://app.example/"), {
        assign: vi.fn(),
        replace: vi.fn(),
      }),
      history: { replaceState: vi.fn() },
    });
    vi.stubGlobal("document", {
      get cookie() {
        return [...mocks.partitioned]
          .map(([key, value]) => `${key}=${value}`)
          .join("; ");
      },
      set cookie(value: string) {
        mocks.cookieWrites.push(value);
        const [pair] = value.split(";");
        const index = pair.indexOf("=");
        if (value.length <= 4096)
          mocks.partitioned.set(pair.slice(0, index), pair.slice(index + 1));
      },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  class Probe extends GraffitiDecentralized {
    shown: { attempt: LoginAttempt; handle?: string }[] = [];
    get manager() {
      return this.sessions;
    }
    get didService() {
      return this.dids;
    }
    get bucketService() {
      return this.buckets;
    }
    constructor() {
      super();
      this.loginUI.prompt = async (attempt, handle) => {
        this.shown.push({ attempt, handle });
      };
    }
  }

  it("rejects an overlapping login without replacing the first attempt", async () => {
    const graffiti = new Probe();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(graffiti.handles, "actorToHandle").mockImplementation(async () => {
      await waiting;
      return "alice";
    });
    const events: GraffitiLoginEvent["detail"][] = [];
    graffiti.sessionEvents.addEventListener("login", (event) =>
      events.push((event as GraffitiLoginEvent).detail),
    );
    const first = graffiti.login({
      actor: "did:example:alice",
      state: "first",
    });
    await graffiti.login({ state: "second" });
    release();
    await first;
    expect(events).toEqual([{ error: expect.any(Error), state: "second" }]);
    expect(graffiti.shown.map(({ attempt }) => attempt.state)).toEqual(["first"]);
    mocks.cancel!();
    expect(events[1]).toMatchObject({
      error: expect.any(Error),
      state: "first",
    });
  });

  it("keeps the request through a recoverable failure and does not close on restoration", async () => {
    const graffiti = new Probe();
    vi.spyOn(graffiti.handles, "actorToHandle").mockResolvedValue("alice");
    vi.spyOn(graffiti.didService, "resolve").mockRejectedValue(new Error("Try again"));
    await graffiti.login({ state: "retry" });
    const attempt = graffiti.manager.loginAttempts.current!;
    const events: GraffitiLoginEvent["detail"][] = [];
    graffiti.sessionEvents.addEventListener("login", (event) =>
      events.push((event as GraffitiLoginEvent).detail),
    );
    await graffiti.manager.login("did:example:alice", attempt);
    await vi.waitFor(() => expect(graffiti.shown).toHaveLength(2));
    expect(graffiti.shown[1].attempt).toBe(attempt);
    expect(events).toEqual([]);
    graffiti.sessionEvents.dispatchEvent(
      new CustomEvent("login", {
        detail: { session: { actor: "did:example:other" } },
      }),
    );
    expect(mocks.close).not.toHaveBeenCalled();
    graffiti.manager.loginAttempts.finish(attempt, {
      session: { actor: "did:example:alice" },
    });
    expect(events.at(-1)).toEqual({
      session: { actor: "did:example:alice" },
      state: "retry",
    });
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it("does not reopen a cancelled attempt after actor resolution finishes", async () => {
    const graffiti = new Probe();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(graffiti.handles, "actorToHandle").mockImplementation(async () => {
      await waiting;
      return "alice";
    });
    const login = graffiti.login({
      actor: "did:example:alice",
      state: "cancel",
    });
    mocks.cancel!();
    release();
    await login;
    expect(graffiti.shown).toEqual([]);
  });

  function sessionFixture(
    callbackId?: string,
    inboxIssuer = "oauth2:https://provider.example",
    callbackResult?: () => Promise<string>,
  ) {
    const authorizationIssuers = {
      authorize: vi
        .fn<AuthorizationIssuersAPI["authorize"]>()
        .mockResolvedValue({ token: "saved-token" }),
      revoke: vi.fn<AuthorizationIssuersAPI["revoke"]>().mockResolvedValue(undefined),
      readCallback: vi
        .fn<AuthorizationIssuersAPI["readCallback"]>()
        .mockImplementation(async (id) =>
          id === callbackId ? (callbackResult?.() ?? "returned-token") : undefined,
        ),
    };
    const accountProviders = {
      choose: vi.fn<AccountProviders["choose"]>().mockResolvedValue({
        redirect: new URL("https://provider.example/choose"),
        requestId: "choose-return",
      }),
      create: vi.fn<AccountProviders["create"]>().mockResolvedValue({
        redirect: new URL("https://provider.example/create"),
        requestId: "create-return",
      }),
      readCallback: vi
        .fn<AccountProviders["readCallback"]>()
        .mockImplementation(async (id) =>
          id === callbackId ? (callbackResult?.() ?? "did:example:alice") : undefined,
        ),
    };
    const inboxes = { getAuthorizationEndpoint: async () => inboxIssuer };
    const sessions = new Sessions({
      authorizationIssuers,
      accountProviders,
      dids: {
        resolve: async (id) => ({
          id,
          service: [
            {
              id: "#graffitiStorageBucket",
              type: "GraffitiStorageBucket",
              serviceEndpoint: "https://provider.example/bucket",
            },
            {
              id: "#graffitiPersonalInbox",
              type: "GraffitiInbox",
              serviceEndpoint: "https://provider.example/inbox",
            },
            {
              id: "#graffitiSharedInbox_0",
              type: "GraffitiInbox",
              serviceEndpoint: "https://provider.example/shared",
            },
          ],
        }),
      },
      storageBuckets: {
        getAuthorizationEndpoint: async () => "oauth2:https://provider.example",
      },
      inboxes,
    });
    const events: GraffitiLoginEvent["detail"][] = [];
    sessions.sessionEvents.addEventListener("login", (event) =>
      events.push((event as GraffitiLoginEvent).detail),
    );
    const ready = new Promise<GraffitiSessionInitializedEvent["detail"]>((resolve) =>
      sessions.sessionEvents.addEventListener(
        "initialized",
        (event) => resolve((event as GraffitiSessionInitializedEvent).detail),
        { once: true },
      ),
    );
    return { sessions, authorizationIssuers, accountProviders, events, ready };
  }

  it("restores sessions when redirect storage is unavailable", async () => {
    const first = sessionFixture();
    await first.ready;
    const attempt = first.sessions.loginAttempts.begin("login");
    await first.sessions.login("did:example:alice", attempt);
    // Ordinary restoration must not depend on either pending-login store.
    for (const name of ["sessionStorage", "localStorage"]) {
      Object.defineProperty(window, name, {
        configurable: true,
        get() {
          throw new Error("Storage unavailable");
        },
      });
    }
    const graffiti = new Probe();
    vi.spyOn(graffiti.handles, "actorToHandle").mockResolvedValue("alice");
    const events: GraffitiLoginEvent["detail"][] = [];
    graffiti.sessionEvents.addEventListener("login", (event) =>
      events.push((event as GraffitiLoginEvent).detail),
    );
    await new Promise<void>((resolve) =>
      graffiti.sessionEvents.addEventListener("initialized", () => resolve(), {
        once: true,
      }),
    );
    expect(events).toEqual([{ session: { actor: "did:example:alice" } }]);
    expect(graffiti.manager.loginAttempts.current).toBeUndefined();
    expect(window.history.replaceState).not.toHaveBeenCalled();
  });

  async function savedLogin() {
    const first = sessionFixture();
    await first.ready;
    const attempt = first.sessions.loginAttempts.begin();
    await first.sessions.login("did:example:alice", attempt);
    return first;
  }

  it("one grant for several services fits in a single login cookie", async () => {
    const first = sessionFixture();
    await first.ready;
    const token = "x".repeat(1400);
    first.authorizationIssuers.authorize.mockResolvedValueOnce({ token });
    await first.sessions.login("did:example:alice");
    const key = "graffiti-sessions-logged-in";
    // Simulate losing both local storage and access to the shared cookie.
    window.localStorage.removeItem(key);
    mocks.cookies.clear();
    const restored = sessionFixture();
    await restored.ready;
    const session = restored.sessions.resolveSession({ actor: "did:example:alice" });
    expect(session.storageBucket.token).toBe(token);
    expect(session.personalInbox.token).toBe(token);
    expect(session.sharedInboxes[0].token).toBe(token);
  });

  it("restores a saved login without cookies or network access", async () => {
    await savedLogin();
    mocks.cookies.clear(); // Safari after a refresh, before storage access.
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Offline"));
    const restored = sessionFixture();
    const logout = vi.fn();
    restored.sessions.sessionEvents.addEventListener("logout", logout);
    await restored.ready;
    expect(network).not.toHaveBeenCalled();
    expect(
      restored.sessions.resolveSession({ actor: "did:example:alice" }).storageBucket
        .token,
    ).toBe("saved-token");
    expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
    expect(logout).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "restores after Safari loses localStorage without ending the same login (shared cookies: %s)",
    async (shared) => {
      await savedLogin();
      const key = "graffiti-sessions-logged-in";
      window.localStorage.removeItem(key);
      if (!shared) mocks.cookies.clear();
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("Offline"));
      const restored = sessionFixture();
      const logout = vi.fn();
      restored.sessions.sessionEvents.addEventListener("logout", logout);
      await restored.ready;

      expect(
        restored.sessions.resolveSession({ actor: "did:example:alice" }).storageBucket
          .token,
      ).toBe("saved-token");
      expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
      // A spurious logout here would erase the guard's restored site approval.
      expect(logout).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(mocks.cookieWrites.at(-1)).toMatch(/; secure; partitioned$/i);
      expect(mocks.cookieWrites.at(-1)).toMatch(/; sameSite=none;/i);
    },
  );

  it("does not restore a partitioned login after explicit logout and localStorage loss", async () => {
    const current = await savedLogin();
    mocks.cookies.clear();
    await current.sessions.logout("did:example:alice");
    window.localStorage.removeItem("graffiti-sessions-logged-in");
    const restored = sessionFixture();
    await restored.ready;
    expect(restored.events).toEqual([]);
    expect(current.authorizationIssuers.revoke).toHaveBeenCalledOnce();
  });

  it("falls back locally for an oversized replacement instead of restoring the old cookie", async () => {
    await savedLogin();
    const key = "graffiti-sessions-logged-in";
    const replacement = mocks.cookies
      .get(key)!
      .replaceAll("saved-token", "x".repeat(4000));
    mocks.cookies.set(key, replacement);
    const current = sessionFixture();
    await current.ready;
    expect(
      current.sessions.resolveSession({ actor: "did:example:alice" }).storageBucket
        .token,
    ).toBe("x".repeat(4000));
    expect(mocks.partitioned.get(`${key}-partitioned`)).toBe("");
    mocks.cookies.clear();
    window.localStorage.removeItem(key);
    const restored = sessionFixture();
    await restored.ready;
    expect(restored.events).toEqual([]);
  });

  it("ends the old login before importing different credentials for the same actor", async () => {
    await savedLogin();
    const cookie = mocks.cookies.get("graffiti-sessions-logged-in")!;
    mocks.cookies.set(
      "graffiti-sessions-logged-in",
      cookie.replaceAll("saved-token", "new-token"),
    );
    const restored = sessionFixture();
    const order: string[] = [];
    for (const type of ["login", "logout"]) {
      restored.sessions.sessionEvents.addEventListener(type, () => order.push(type));
    }
    await restored.ready;
    expect(order).toEqual(["logout", "login"]);
    expect(
      restored.sessions.resolveSession({ actor: "did:example:alice" }).storageBucket
        .token,
    ).toBe("new-token");
  });

  it("honors shared-cookie logout before making a request and clears the local fallback", async () => {
    await savedLogin();
    const graffiti = new Probe();
    vi.spyOn(graffiti.handles, "actorToHandle").mockResolvedValue("alice");
    await new Promise<void>((resolve) =>
      graffiti.sessionEvents.addEventListener("initialized", () => resolve(), {
        once: true,
      }),
    );
    const put = vi
      .spyOn(graffiti.bucketService, "put")
      .mockRejectedValue(new Error("Should not reach the server"));
    const logout = vi.fn();
    graffiti.sessionEvents.addEventListener("logout", logout);
    // Another embedding site changes the shared cookie, not this site's storage.
    const key = "graffiti-sessions-logged-in";
    mocks.cookies.set(key, "[]");

    await expect(
      graffiti.post({ value: {}, channels: [] }, { actor: "did:example:alice" }),
    ).rejects.toThrow("Not logged in");
    expect(put).not.toHaveBeenCalled();
    expect(logout).toHaveBeenCalledOnce();
    expect(logout.mock.calls[0][0].detail).toEqual({
      actor: "did:example:alice",
    });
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

    expect(() => current.sessions.resolveSession({ actor: alice.actor })).toThrow(
      "Not logged in",
    );
    expect(current.sessions.resolveSession({ actor: bob.actor }).actor).toBe(bob.actor);
    mocks.cookies.clear();
    const nextLoad = sessionFixture();
    await nextLoad.ready;
    expect(nextLoad.events).toEqual([{ session: { actor: bob.actor } }]);
  });

  it("does not adopt a replacement login under an open page's existing approval", async () => {
    const current = await savedLogin();
    const key = "graffiti-sessions-logged-in";
    const replacement = mocks.cookies
      .get(key)!
      .replaceAll("saved-token", "replacement-token");
    const logout = vi.fn();
    current.sessions.sessionEvents.addEventListener("logout", logout);
    mocks.cookies.set(key, replacement);

    expect(() =>
      current.sessions.resolveSession({ actor: "did:example:alice" }),
    ).toThrow("Not logged in");
    expect(logout).toHaveBeenCalledOnce();
    expect(logout.mock.calls[0][0].detail).toEqual({
      actor: "did:example:alice",
    });
    expect(mocks.cookies.get(key)).toBe(replacement);
    const nextLoad = sessionFixture();
    await nextLoad.ready;
    expect(
      nextLoad.sessions.resolveSession({ actor: "did:example:alice" }).storageBucket
        .token,
    ).toBe("replacement-token");
  });

  it.each([true, false])(
    "clears a restored login only when an operation reports unauthorized (unauthorized: %s)",
    async (unauthorized) => {
      await savedLogin();
      mocks.cookies.clear();
      const graffiti = new Probe();
      vi.spyOn(graffiti.handles, "actorToHandle").mockResolvedValue("alice");
      await new Promise<void>((resolve) =>
        graffiti.sessionEvents.addEventListener("initialized", () => resolve(), {
          once: true,
        }),
      );
      const failure = unauthorized
        ? new GraffitiErrorUnauthorized("Revoked")
        : new Error("Offline");
      vi.spyOn(graffiti.bucketService, "put").mockRejectedValue(failure);
      vi.spyOn(graffiti.bucketService, "delete").mockResolvedValue();
      const revoke = vi.spyOn(graffiti.authorizationIssuers, "revoke");
      const logout = vi.fn();
      graffiti.sessionEvents.addEventListener("logout", logout);

      await expect(
        graffiti.post({ value: {}, channels: [] }, { actor: "did:example:alice" }),
      ).rejects.toBe(failure);
      expect(revoke).not.toHaveBeenCalled(); // No extra request to revoke an invalid token.
      expect(logout).toHaveBeenCalledTimes(unauthorized ? 1 : 0);
      if (unauthorized)
        expect(logout.mock.calls[0][0].detail).toEqual({
          actor: "did:example:alice",
        });
      const nextLoad = sessionFixture();
      await nextLoad.ready;
      expect(nextLoad.events).toEqual(
        unauthorized ? [] : [{ session: { actor: "did:example:alice" } }],
      );
    },
  );

  it.each(["get", "getMedia"] as const)(
    "forgets the session inside read options when %s is unauthorized",
    async (method) => {
      await savedLogin();
      const graffiti = new Probe();
      vi.spyOn(graffiti.handles, "actorToHandle").mockResolvedValue("alice");
      await new Promise<void>((resolve) =>
        graffiti.sessionEvents.addEventListener("initialized", () => resolve(), {
          once: true,
        }),
      );
      const failure = new GraffitiErrorUnauthorized("Expired token");
      vi.spyOn(graffiti.inboxes, "query").mockImplementation(() => {
        throw failure;
      });
      const logout = vi.fn();
      graffiti.sessionEvents.addEventListener("logout", logout);
      await expect(
        graffiti[method](
          graffiti.objectUrlEncoder.encode("did:example:alice", "missing"),
          {},
          { session: { actor: "did:example:alice" }, refresh: true },
        ),
      ).rejects.toBe(failure);
      expect(logout.mock.calls.map(([event]) => event.detail)).toEqual([
        { actor: "did:example:alice" },
      ]);
      const restored = sessionFixture();
      await restored.ready;
      expect(restored.events).toEqual([]);
    },
  );

  it("announces an invalid session before yielding a discovery error", async () => {
    await savedLogin();
    const graffiti = new Probe();
    vi.spyOn(graffiti.handles, "actorToHandle").mockResolvedValue("alice");
    await new Promise<void>((resolve) =>
      graffiti.sessionEvents.addEventListener("initialized", () => resolve(), {
        once: true,
      }),
    );
    const failure = new GraffitiErrorUnauthorized("Expired token");
    vi.spyOn(graffiti.inboxes, "query").mockImplementation(() => {
      throw failure;
    });
    const logout = vi.fn();
    graffiti.sessionEvents.addEventListener("logout", logout);
    const stream = graffiti.discover(
      ["session-test"],
      {},
      { session: { actor: "did:example:alice" } },
    );
    try {
      expect(await stream.next()).toMatchObject({
        done: false,
        value: { error: failure },
      });
      // Consumers may stop at this error without asking for another result.
      expect(logout.mock.calls.map(([event]) => event.detail)).toEqual([
        { actor: "did:example:alice" },
      ]);
    } finally {
      await stream.return({ cursor: "" });
    }
  });

  it("does not erase a newer login when an old tab discovers its token was revoked", async () => {
    const old = await savedLogin();
    const key = "graffiti-sessions-logged-in";
    const replacement = mocks.cookies
      .get(key)!
      .replaceAll("saved-token", "replacement-token");
    // A different tab has logged in again before this tab notices revocation.
    mocks.cookies.set(key, replacement);
    window.localStorage.setItem(key, replacement);
    const logout = vi.fn();
    old.sessions.sessionEvents.addEventListener("logout", logout);
    old.sessions.forget("did:example:alice");
    expect(logout).toHaveBeenCalledOnce();
    expect(old.authorizationIssuers.revoke).not.toHaveBeenCalled();
    const restored = sessionFixture();
    await restored.ready;
    expect(
      restored.sessions.resolveSession({ actor: "did:example:alice" }).storageBucket
        .token,
    ).toBe("replacement-token");
    expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
  });

  it("restores the exact grant after a redirect and completes it only once", async () => {
    const first = sessionFixture();
    await first.ready;
    const requestId = "authorization-return";
    first.authorizationIssuers.authorize.mockResolvedValue({
      redirect: new URL("https://provider.example/authorize"),
      requestId,
    });
    const attempt = first.sessions.loginAttempts.begin("redirect");
    await first.sessions.login("did:example:alice", attempt);
    const resumed = sessionFixture(requestId);
    await resumed.ready;
    expect(resumed.authorizationIssuers.readCallback).toHaveBeenCalledWith(requestId);
    expect(resumed.events).toEqual([
      { session: { actor: "did:example:alice" }, state: "redirect" },
    ]);
    const replay = sessionFixture(requestId);
    expect((await replay.ready)?.error).toBeUndefined();
    expect(replay.events).toEqual([{ session: { actor: "did:example:alice" } }]);
    expect(replay.authorizationIssuers.readCallback).not.toHaveBeenCalled();
    const restored = sessionFixture();
    await restored.ready;
    expect(restored.events).toEqual([{ session: { actor: "did:example:alice" } }]);
  });

  it("resumes the second issuer with the first issuer's grant intact", async () => {
    const first = sessionFixture(undefined, "oauth2:https://inboxes.example");
    await first.ready;
    first.authorizationIssuers.authorize
      .mockResolvedValueOnce({ token: "bucket-token" })
      .mockResolvedValueOnce({
        redirect: new URL("https://inboxes.example/authorize"),
        requestId: "inbox-return",
      });
    const actor = "did:example:alice";
    await first.sessions.login(actor, first.sessions.loginAttempts.begin("two-grants"));
    const [bucket, inboxes] = first.authorizationIssuers.authorize.mock.calls;
    expect(bucket).toEqual([
      "oauth2:https://provider.example",
      ["https://provider.example/bucket"],
    ]);
    expect(inboxes).toEqual([
      "oauth2:https://inboxes.example",
      ["https://provider.example/inbox", "https://provider.example/shared"],
    ]);

    const resumed = sessionFixture("inbox-return");
    await resumed.ready;
    expect(resumed.events).toEqual([{ state: "two-grants", session: { actor } }]);
    const session = resumed.sessions.resolveSession({ actor });
    expect(session.storageBucket.token).toBe("bucket-token");
    expect(session.personalInbox.token).toBe("returned-token");
    expect(session.sharedInboxes[0].token).toBe("returned-token");
    expect(resumed.authorizationIssuers.revoke).not.toHaveBeenCalled();

    // Going back to the original tab cannot revoke the completed session.
    first.sessions.loginAttempts.finish(first.sessions.loginAttempts.current!, {
      error: new Error("Cancelled"),
    });
    expect(first.authorizationIssuers.revoke).not.toHaveBeenCalled();
  });

  it.each(["cancel", "denied", "retry"])(
    "revokes the first grant when the second authorization fails (%s)",
    async (action) => {
      const first = sessionFixture(undefined, "oauth2:https://inboxes.example");
      await first.ready;
      first.authorizationIssuers.authorize
        .mockResolvedValueOnce({ token: "bucket-token" })
        .mockResolvedValueOnce({
          redirect: new URL("https://inboxes.example/authorize"),
          requestId: "inbox-return",
        });
      const attempt = first.sessions.loginAttempts.begin("two-grants");
      await first.sessions.login("did:example:alice", attempt);
      const error = new Error("Cancelled");
      if (action === "cancel") {
        first.sessions.loginAttempts.finish(attempt, { error });
        expect(first.authorizationIssuers.revoke).toHaveBeenCalledExactlyOnceWith(
          "oauth2:https://provider.example",
          "bucket-token",
        );
        return;
      }

      const resumed = sessionFixture("inbox-return", undefined, async () => {
        throw error;
      });
      if (action === "retry") resumed.sessions.onLoginError = vi.fn();
      await resumed.ready;
      expect(resumed.authorizationIssuers.revoke).toHaveBeenCalledExactlyOnceWith(
        "oauth2:https://provider.example",
        "bucket-token",
      );
      if (action === "retry") {
        expect(resumed.sessions.loginAttempts.current?.authorization).toBeUndefined();
        expect(resumed.sessions.onLoginError).toHaveBeenCalledWith(
          expect.anything(),
          error,
          "did:example:alice",
        );
      } else {
        expect(resumed.events).toEqual([expect.objectContaining({ error })]);
      }
    },
  );

  it("ignores duplicate selections and a redirect returned after cancellation", async () => {
    const { sessions, accountProviders, ready } = sessionFixture();
    await ready;
    let finish!: (result: { redirect: URL; requestId: string }) => void;
    accountProviders.choose.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const attempt = sessions.loginAttempts.begin("cancel");
    const waiting = sessions.selectIdentity(
      "choose",
      "https://provider.example",
      attempt,
    );
    await sessions.selectIdentity("create", "https://provider.example", attempt);
    expect(accountProviders.create).not.toHaveBeenCalled();
    sessions.loginAttempts.finish(attempt, { error: new Error("Cancelled") });
    finish({
      redirect: new URL("https://provider.example/choose"),
      requestId: "late",
    });
    await waiting;
    expect(window.location.assign).not.toHaveBeenCalled();
    const late = sessionFixture("late");
    await late.ready;
    expect(late.accountProviders.readCallback).not.toHaveBeenCalled();
  });

  it.each(["choose", "create"] as const)(
    "accepts an immediate actor and token from %s when local storage is unavailable",
    async (action) => {
      const { sessions, accountProviders, events, ready } = sessionFixture();
      await ready;
      vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
        throw new Error("Local storage is unavailable");
      });
      const actor = "did:example:bob";
      accountProviders[action].mockResolvedValueOnce({ actor });
      await sessions.selectIdentity(
        action,
        "https://provider.example",
        sessions.loginAttempts.begin("direct"),
      );
      expect(events).toEqual([{ state: "direct", session: { actor } }]);
      expect(accountProviders.readCallback).not.toHaveBeenCalled();
    },
  );

  it.each(["choose", "create"] as const)(
    "automatically authorizes the actor returned by %s",
    async (action) => {
      const first = sessionFixture();
      await first.ready;
      const attempt = first.sessions.loginAttempts.begin("from-app");
      await first.sessions.selectIdentity(action, "https://provider.example", attempt);
      const requestId = `${action}-return`;
      const resumed = sessionFixture(requestId);
      await resumed.ready;
      expect(resumed.accountProviders.readCallback).toHaveBeenCalledWith(requestId);
      expect(resumed.authorizationIssuers.authorize).toHaveBeenCalledOnce();
      expect(resumed.events).toEqual([
        { state: "from-app", session: { actor: "did:example:alice" } },
      ]);
    },
  );

  it("revokes a token arriving after cancellation without completing a newer login", async () => {
    const { sessions, authorizationIssuers, events, ready } = sessionFixture();
    await ready;
    let grant!: (result: { token: string }) => void;
    authorizationIssuers.authorize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const first = sessions.loginAttempts.begin("old");
    const waiting = sessions.login("did:example:alice", first);
    await vi.waitFor(() =>
      expect(authorizationIssuers.authorize).toHaveBeenCalledOnce(),
    );
    sessions.loginAttempts.finish(first, { error: new Error("Cancelled") });
    await sessions.login("did:example:alice", sessions.loginAttempts.begin("new"));
    grant({ token: "old-token" });
    await waiting;
    expect(authorizationIssuers.revoke).toHaveBeenCalledWith(
      "oauth2:https://provider.example",
      "old-token",
    );
    expect(events.map((event) => event.state)).toEqual(["old", "new"]);
  });

  it("keeps simultaneous returns independent after tab storage loss", async () => {
    const first = sessionFixture(),
      second = sessionFixture();
    await Promise.all([first.ready, second.ready]);
    await first.sessions.selectIdentity(
      "choose",
      "https://provider.example",
      first.sessions.loginAttempts.begin("one"),
    );
    await second.sessions.selectIdentity(
      "create",
      "https://provider.example",
      second.sessions.loginAttempts.begin("two"),
    );
    Object.assign(window, { sessionStorage: storage() });
    for (const [state, requestId] of [
      ["two", "create-return"],
      ["one", "choose-return"],
    ]) {
      const resumed = sessionFixture(requestId);
      await resumed.ready;
      expect(resumed.events.some((event) => event.state === state)).toBe(true);
    }
  });

  it("revokes a returned grant if its saved login was cancelled while waiting for the issuer", async () => {
    const issuer = "oauth2:https://provider.example";
    const first = sessionFixture();
    await first.ready;
    first.authorizationIssuers.authorize.mockResolvedValue({
      redirect: new URL("https://provider.example/authorize"),
      requestId: "auth-return",
    });
    const attempt = first.sessions.loginAttempts.begin("cancel-me");
    await first.sessions.login("did:example:alice", attempt);

    const grant = Promise.withResolvers<string>();
    const returned = sessionFixture("auth-return", issuer, () => grant.promise);
    expect(returned.authorizationIssuers.readCallback).toHaveBeenCalledWith(
      "auth-return",
    );
    first.sessions.loginAttempts.finish(attempt, { error: new Error("Cancelled") });
    grant.resolve("late-token");
    await returned.ready;
    expect(returned.events).toEqual([]);
    expect(returned.authorizationIssuers.revoke).toHaveBeenCalledWith(
      issuer,
      "late-token",
    );
  });

  it("allows a fresh login after Back restores the picker from browser history", async () => {
    const { sessions, events, ready } = sessionFixture();
    await ready;
    await sessions.selectIdentity(
      "choose",
      "https://provider.example",
      sessions.loginAttempts.begin("first"),
    );
    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    expect(events).toEqual([{ state: "first", error: expect.any(Error) }]);
    expect(sessions.loginAttempts.begin("again").state).toBe("again");
    const lateReturn = sessionFixture("choose-return");
    await lateReturn.ready;
    expect(lateReturn.accountProviders.readCallback).not.toHaveBeenCalled();
  });

  it("leaves an abandoned request alone on an ordinary visit", async () => {
    const first = sessionFixture();
    await first.ready;
    await first.sessions.selectIdentity(
      "choose",
      "https://provider.example",
      first.sessions.loginAttempts.begin("abandoned"),
    );
    const next = sessionFixture();
    await next.ready;
    expect(next.events).toEqual([]);
    expect(next.sessions.loginAttempts.current).toBeUndefined();
    expect(next.accountProviders.readCallback).toHaveBeenCalledWith("choose-return");
    const returned = sessionFixture("choose-return");
    await returned.ready;
    expect(returned.events).toEqual([
      { state: "abandoned", session: { actor: "did:example:alice" } },
    ]);
  });

  it("stops trying an abandoned request after ten minutes", async () => {
    const first = sessionFixture();
    await first.ready;
    await first.sessions.selectIdentity(
      "choose",
      "https://provider.example",
      first.sessions.loginAttempts.begin("expired"),
    );
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000 + 1);
    const late = sessionFixture("choose-return");
    await late.ready;
    expect(late.accountProviders.readCallback).not.toHaveBeenCalled();
    expect(late.events).toEqual([]);
  });

  it.each([undefined, 0, 1])(
    "keeps logout correlation through multiple providers (failed step=%s)",
    async (failedStep) => {
      const { sessions, authorizationIssuers, ready } = sessionFixture(
        undefined,
        "oauth2:https://second.example",
      );
      await ready;
      authorizationIssuers.authorize
        .mockResolvedValueOnce({ token: "saved-token" })
        .mockResolvedValueOnce({ token: "second-token" });
      const actor = "did:example:alice";
      await sessions.login(actor, sessions.loginAttempts.begin("login-request"));
      const events: GraffitiLogoutEvent["detail"][] = [];
      sessions.sessionEvents.addEventListener("logout", (event) =>
        events.push((event as GraffitiLogoutEvent).detail),
      );

      authorizationIssuers.revoke.mockImplementation(async () => {
        if (authorizationIssuers.revoke.mock.calls.length - 1 === failedStep)
          throw new Error("Revocation failed");
      });
      await sessions.logout(actor, { state: "logout-request" });
      expect(authorizationIssuers.revoke.mock.calls).toEqual([
        ["oauth2:https://second.example", "second-token"],
        ["oauth2:https://provider.example", "saved-token"],
      ]);
      expect(events).toEqual([
        {
          actor,
          state: "logout-request",
          ...(failedStep === undefined ? {} : { error: expect.any(Error) }),
        },
      ]);
      expect(() => sessions.resolveSession({ actor })).toThrow("Not logged in");
      expect(events.at(-1)).toEqual({ actor });
    },
  );

  it("returns the public logout state when the session is missing", async () => {
    const graffiti = new Probe();
    const events: GraffitiLogoutEvent["detail"][] = [];
    graffiti.sessionEvents.addEventListener("logout", (event) =>
      events.push((event as GraffitiLogoutEvent).detail),
    );
    await graffiti.logout(
      { actor: "did:example:missing" },
      { state: "missing-request" },
    );
    expect(events).toEqual([
      {
        actor: "did:example:missing",
        state: "missing-request",
        error: expect.any(Error),
      },
    ]);
  });

  it("releases a failed identity return so the user can try again", async () => {
    const first = sessionFixture();
    await first.ready;
    await first.sessions.selectIdentity(
      "create",
      "https://provider.example",
      first.sessions.loginAttempts.begin("create"),
    );
    const resumed = sessionFixture("create-return", undefined, async () => {
      throw new Error("Invalid identity");
    });
    await resumed.ready;
    expect(resumed.events).toEqual([{ error: expect.any(Error), state: "create" }]);
    expect(resumed.authorizationIssuers.authorize).not.toHaveBeenCalled();
    expect(resumed.sessions.loginAttempts.begin("retry").state).toBe("retry");
  });

  it("keeps simultaneous logouts independent", async () => {
    const { sessions, authorizationIssuers, ready } = sessionFixture();
    await ready;
    const actors = ["did:example:alice", "did:example:bob"];
    for (const actor of actors) {
      const attempt = sessions.loginAttempts.begin();
      authorizationIssuers.authorize.mockResolvedValueOnce({
        token: `${actor}-token`,
      });
      await sessions.login(actor, attempt);
    }
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    authorizationIssuers.revoke.mockImplementation(async () => {
      await waiting;
    });
    const events: GraffitiLogoutEvent["detail"][] = [];
    sessions.sessionEvents.addEventListener("logout", (event) =>
      events.push((event as GraffitiLogoutEvent).detail),
    );
    const pending = actors.map((actor, index) =>
      sessions.logout(actor, { state: `logout-${index}` }),
    );
    expect(authorizationIssuers.revoke.mock.calls).toEqual(
      actors.map((actor) => ["oauth2:https://provider.example", `${actor}-token`]),
    );
    expect(events).toEqual([]);
    release();
    await Promise.all(pending);
    expect(events).toEqual(
      actors.map((actor, index) => ({ actor, state: `logout-${index}` })),
    );
  });
});
