import { afterEach, beforeEach, expect, it, vi } from "vitest";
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
  const resumed = new AccountProviders();
  expect(resumed.captureCallback(callback)).toBe(requestId);
  expect(window.history.replaceState).toHaveBeenCalledWith(undefined, "", window.location.href);
  await expect(resumed.readCallback("wrong")).rejects.toThrow();
  await expect(resumed.readCallback(requestId)).resolves.toBe("did:example:bob");
  await expect(resumed.readCallback(requestId)).rejects.toThrow();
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

it("ignores unrelated actor parameters", () => {
  expect(new AccountProviders().captureCallback(new URL("https://app.example/?actor=bob"))).toBeUndefined();
});

it.each([
  ["choose", "Account selection was cancelled."],
  ["create", "Account creation was cancelled."],
] as const)("reports when the user cancels %s after a redirect", async (action, message) => {
  const { redirect, requestId } = await new AccountProviders()[action](providerEndpoint);
  const returnUrl = redirect!.searchParams.get("redirect_uri")!;
  const resumed = new AccountProviders();
  resumed.captureCallback(new URL(action === "create" ? decodeURIComponent(returnUrl) : returnUrl));
  await expect(resumed.readCallback(requestId!)).rejects.toThrow(new Error(message));
});

it("gives each outstanding provider redirect its own ID", async () => {
  const provider = new AccountProviders();
  const first = await provider.choose(providerEndpoint);
  const second = await provider.choose(providerEndpoint);
  expect(first.requestId).not.toBe(second.requestId);
});
