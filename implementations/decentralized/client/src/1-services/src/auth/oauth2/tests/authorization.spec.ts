import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizationIssuersTests } from "../../../../tests/index.js";
import { AuthorizationIssuers } from "../index.js";
import { ExpiringStorage } from "../../../../../0-shared/expiring-storage.js";
import * as oauth from "openid-client";

// Copy native ESM exports so each test can replace and restore them with spies.
vi.mock("openid-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("openid-client")>(),
}));

function providerReturn(redirect: URL, page = "https://app.example/") {
  const callback = new URL(page);
  callback.searchParams.set("code", "fixture");
  callback.searchParams.set("state", redirect.searchParams.get("state")!);
  return callback;
}

describe("AuthorizationIssuers", () => {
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
    vi.spyOn(oauth, "discovery").mockResolvedValue({} as any);
    vi.spyOn(oauth, "randomState").mockReturnValue("oauth-state");
    vi.spyOn(oauth, "buildAuthorizationUrl").mockImplementation((_config, params) =>
      new URL("https://provider.example/authorize?" + new URLSearchParams(params)));
    vi.spyOn(oauth, "authorizationCodeGrant").mockResolvedValue({ access_token: "token" } as any);
    vi.spyOn(oauth, "tokenRevocation").mockResolvedValue(undefined);
    vi.stubGlobal("window", {
      location: Object.assign(new URL("https://app.example/#room"), { assign: vi.fn(), replace: vi.fn() }),
      sessionStorage: storage(), localStorage: storage(), history: { replaceState: vi.fn() },
    });
    vi.stubGlobal("document", { title: "Test", cookie: "" });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  authorizationIssuersTests(
    () => new AuthorizationIssuers(),
    "oauth2:https://provider.example",
    ["https://provider.example/bucket", "https://provider.example/inbox"],
    (redirect) => {
      window.location.href = providerReturn(redirect).href;
    },
  );

  it.each([false, true])("exchanges only the matching return once (failure=%s)", async failure => {
    const auth = new AuthorizationIssuers();
    const result = await auth.authorize("oauth2:https://provider.example", ["https://provider.example/bucket"]);
    const requestId = result.requestId!;
    expect(requestId).toBeTruthy();
    const callback = providerReturn(result.redirect!);
    expect(window.location.assign).not.toHaveBeenCalled();
    Object.assign(window, { sessionStorage: storage() });
    window.location.href = callback.href;
    const resumed = new AuthorizationIssuers();
    await expect(resumed.readCallback("different")).resolves.toBeUndefined();
    expect(oauth.authorizationCodeGrant).not.toHaveBeenCalled();
    expect(window.history.replaceState).not.toHaveBeenCalled();
    if (failure) {
      vi.mocked(oauth.authorizationCodeGrant).mockRejectedValueOnce(new Error("Denied"));
      await expect(resumed.readCallback(requestId)).rejects.toThrow("Denied");
    } else {
      await expect(resumed.readCallback(requestId)).resolves.toBe("token");
    }
    expect(window.history.replaceState).toHaveBeenCalledWith(undefined, "", "https://app.example/#room");
    await expect(resumed.readCallback(requestId)).resolves.toBeUndefined();
    expect(oauth.authorizationCodeGrant).toHaveBeenCalledOnce();
  });

  it("leaves unrelated returns and returns to other origins or paths alone", async () => {
    const auth = new AuthorizationIssuers();
    const { redirect, requestId } = await auth.authorize("oauth2:https://provider.example", []);
    for (const url of [
      new URL("https://app.example/?code=fixture&state=unrelated"),
      providerReturn(redirect!, "https://app.example/elsewhere"),
      providerReturn(redirect!, "https://app.example:8443/"),
    ]) {
      window.location.href = url.href;
      await expect(auth.readCallback(requestId!)).resolves.toBeUndefined();
    }
    expect(window.history.replaceState).not.toHaveBeenCalled();
    expect(oauth.authorizationCodeGrant).not.toHaveBeenCalled();
    window.location.href = providerReturn(redirect!).href;
    await expect(auth.readCallback(requestId!)).resolves.toBe("token");
  });

  it("keeps redirects in separate tabs independent", async () => {
    const auth = new AuthorizationIssuers();
    const callbacks = new Map<string, URL>();
    for (const id of ["one", "two"]) {
      vi.mocked(oauth.randomState).mockReturnValueOnce("state-" + id);
      const { redirect, requestId } = await auth.authorize("oauth2:https://provider.example", []);
      callbacks.set(requestId!, providerReturn(redirect!));
    }
    expect(callbacks.size).toBe(2);
    const [firstId, secondId] = callbacks.keys();
    window.location.href = callbacks.get(secondId!)!.href;
    await expect(auth.readCallback(firstId!)).resolves.toBeUndefined();
    expect(oauth.authorizationCodeGrant).not.toHaveBeenCalled();
    expect(window.history.replaceState).not.toHaveBeenCalled();
    for (const [id, callback] of [...callbacks].reverse()) {
      const resumed = new AuthorizationIssuers();
      window.location.href = callback.href;
      await expect(resumed.readCallback(id)).resolves.toBe("token");
    }
    expect(oauth.authorizationCodeGrant).toHaveBeenCalledTimes(2);
  });

  it("expires abandoned redirect records without consuming another active redirect", () => {
    const pending = new ExpiringStorage("test-pending:");
    pending.save("old", { state: "old" });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60 * 1000 + 1);
    pending.save("new", { state: "new" });
    expect(window.localStorage.getItem("test-pending:old")).toBeNull();
    expect(pending.load("missing")).toBeUndefined();
    expect(pending.load("new")).toEqual({ state: "new" });
    pending.remove("new");
    expect(pending.load("new")).toBeUndefined();
  });

  it.each([false, true])("awaits token revocation and propagates its failure (failure=%s)", async failure => {
    const authorization = new AuthorizationIssuers();
    if (failure) vi.mocked(oauth.tokenRevocation).mockRejectedValueOnce(new Error("Revocation failed"));
    const logout = authorization.revoke("oauth2:https://provider.example", "token");
    if (failure) await expect(logout).rejects.toThrow("Revocation failed");
    else await expect(logout).resolves.toBeUndefined();
    expect(oauth.tokenRevocation).toHaveBeenCalledWith(expect.anything(), "token");
  });

  it("reports a failed Node OAuth callback to the caller", async () => {
    vi.stubGlobal("window", undefined);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const authorization = new AuthorizationIssuers();
      vi.mocked(oauth.authorizationCodeGrant).mockRejectedValueOnce(new Error("Denied"));
      const login = expect(authorization.authorize("oauth2:https://provider.example", [])).rejects.toThrow("Denied");
      await vi.waitFor(() => expect(output).toHaveBeenCalledTimes(2));
      const authorizeUrl = new URL(String(output.mock.calls[1][0]));
      const callback = providerReturn(authorizeUrl, authorizeUrl.searchParams.get("redirect_uri")!);
      expect((await fetch(callback)).status).toBe(400);
      await login;
    } finally {
      output.mockRestore();
    }
  });
});
