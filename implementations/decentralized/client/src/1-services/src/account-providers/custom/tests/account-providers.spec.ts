import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accountProvidersTests } from "../../../../tests/index.js";
import { AccountProviders } from "../index.js";

const providerEndpoint = "https://provider.example";
const metadata = {
  create: "/register/new?lang=en",
  choose: "https://accounts.example/picker?lang=en",
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => {
    if (new Request(input).url === providerEndpoint + "/.well-known/graffiti-account-provider.json") {
      return Response.json(metadata);
    }
    return new Response(null, { status: 404 });
  }));
  const items = new Map<string, string>();
  vi.stubGlobal("window", {
    location: new URL("https://app.example/login?room=one#thread"),
    history: { replaceState: vi.fn() },
    localStorage: {
      get length() { return items.size; },
      key: (i: number) => Array.from(items.keys())[i],
      getItem: (key: string) => items.get(key),
      setItem: (key: string, value: string) => items.set(key, value),
      removeItem: (key: string) => items.delete(key),
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

accountProvidersTests(() => new AccountProviders(), providerEndpoint, (redirect, action) => {
  const returnUrl = redirect.searchParams.get("redirect_uri")!;
  const callback = new URL(action === "create" ? decodeURIComponent(returnUrl) : returnUrl);
  callback.searchParams.set("actor", "did:example:bob");
  window.location.href = callback.href;
});

it.each(["choose", "create"] as const)("uses the advertised %s page and resumes the matching request", async action => {
  const result = await new AccountProviders()[action](providerEndpoint);
  const requestId = result.requestId!;
  expect(requestId).toBeTruthy();
  const page = new URL(result.redirect!);
  const returnUrl = page.searchParams.get("redirect_uri")!;
  page.searchParams.delete("redirect_uri");
  expect(page.href).toBe(new URL(metadata[action], providerEndpoint).href);
  const callback = new URL(action === "create" ? decodeURIComponent(returnUrl) : returnUrl);
  expect(callback.searchParams.has("room")).toBe(false);
  expect(callback.hash).toBe("");
  callback.searchParams.set("actor", encodeURIComponent("did:example:bob"));
  const original = window.location.href;
  window.location.href = callback.href;
  const resumed = new AccountProviders();
  await expect(resumed.readCallback("wrong")).resolves.toBeUndefined();
  expect(window.history.replaceState).not.toHaveBeenCalled();
  await expect(resumed.readCallback(requestId)).resolves.toBe("did:example:bob");
  expect(window.history.replaceState).toHaveBeenCalledWith(undefined, "", original);
  await expect(resumed.readCallback(requestId)).resolves.toBeUndefined();
});

it.each([
  ["a missing document", new Response(null, { status: 404 })],
  ["a non-JSON document", new Response("<html>Not a provider</html>")],
  ["an omitted creation page", Response.json({ choose: "/picker" })],
  ["an insecure creation page", Response.json({ ...metadata, create: "http://accounts.example/register" })],
] as const)("rejects %s before saving a redirect", async (_reason, response) => {
  vi.mocked(fetch).mockResolvedValueOnce(response);
  await expect(new AccountProviders().create(providerEndpoint)).rejects.toThrow();
  expect(window.localStorage.length).toBe(0);
});

it("requires an HTTPS provider before requesting metadata", async () => {
  await expect(new AccountProviders().choose("http://provider.example")).rejects.toThrow("HTTPS");
  expect(fetch).not.toHaveBeenCalled();
});

it("ignores unrelated actor parameters", async () => {
  const provider = new AccountProviders();
  const { requestId } = await provider.choose(providerEndpoint);
  window.location.href = "https://app.example/login?actor=bob";
  await expect(provider.readCallback(requestId!)).resolves.toBeUndefined();
  expect(window.history.replaceState).not.toHaveBeenCalled();
});

it.each([
  ["choose", "Account selection was cancelled."],
  ["create", "Account creation was cancelled."],
] as const)("reports when the user cancels %s after a redirect", async (action, message) => {
  const { redirect, requestId } = await new AccountProviders()[action](providerEndpoint);
  const returnUrl = redirect!.searchParams.get("redirect_uri")!;
  const resumed = new AccountProviders();
  window.location.href = action === "create" ? decodeURIComponent(returnUrl) : returnUrl;
  await expect(resumed.readCallback(requestId!)).rejects.toThrow(new Error(message));
  await expect(resumed.readCallback(requestId!)).resolves.toBeUndefined();
});

it("leaves a nonmatching request available to finish in another tab", async () => {
  const provider = new AccountProviders();
  const first = await provider.choose(providerEndpoint);
  const second = await provider.choose(providerEndpoint);
  const firstReturn = new URL(first.redirect!.searchParams.get("redirect_uri")!);
  const secondReturn = new URL(second.redirect!.searchParams.get("redirect_uri")!);
  firstReturn.searchParams.set("actor", "did:example:alice");
  secondReturn.searchParams.set("actor", "did:example:bob");

  window.location.href = secondReturn.href;
  const inSecondTab = new AccountProviders();
  await expect(inSecondTab.readCallback(first.requestId!)).resolves.toBeUndefined();
  expect(window.history.replaceState).not.toHaveBeenCalled();
  await expect(inSecondTab.readCallback(second.requestId!)).resolves.toBe("did:example:bob");

  window.location.href = firstReturn.href;
  await expect(new AccountProviders().readCallback(first.requestId!)).resolves.toBe("did:example:alice");
});
