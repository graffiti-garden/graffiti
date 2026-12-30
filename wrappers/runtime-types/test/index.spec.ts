import type { Graffiti } from "@graffiti-garden/api";
import { normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import { describe, expect, it, vi } from "vitest";
import {
  GraffitiJSONSchemaSchema,
  GraffitiObjectSchema,
  GraffitiObjectUrlSchema,
  GraffitiOptionalSessionSchema,
  GraffitiPostObjectSchema,
  GraffitiRuntimeTypes,
  GraffitiSessionSchema,
} from "../src/index.js";

const actor = "https://example.com/actors/alice";
const objectUrl = "https://example.com/objects/1";
const session = { actor, token: "implementation-specific" };
const schema = { type: "object" } as const;

function createSubject() {
  const sessionEvents = new EventTarget();
  const object = {
    value: { message: "hello" },
    channels: ["posts"],
    url: objectUrl,
    actor,
  };

  async function* stream() {
    return { cursor: "cursor" };
  }

  const discoverStream = stream();
  const continueStream = stream();
  const methods = {
    sessionEvents,
    login: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    handleToActor: vi.fn().mockResolvedValue(actor),
    actorToHandle: vi.fn().mockResolvedValue("alice.example"),
    post: vi.fn().mockResolvedValue(object),
    get: vi.fn().mockResolvedValue(object),
    delete: vi.fn().mockResolvedValue(object),
    flush: vi.fn().mockResolvedValue(undefined),
    discover: vi.fn().mockReturnValue(discoverStream),
    continueDiscover: vi.fn().mockReturnValue(continueStream),
  };

  return {
    methods,
    wrapper: new GraffitiRuntimeTypes(methods as unknown as Graffiti),
    results: { object, discoverStream, continueStream },
  };
}

describe("GraffitiRuntimeTypes", () => {
  it("validates every method's arguments before delegation", () => {
    const { methods, wrapper } = createSubject();
    const cases: Array<
      [
        keyof typeof methods,
        ReturnType<typeof vi.fn>,
        unknown[],
      ]
    > = [
      ["flush", methods.flush, [{}, session]],
      ["flush", methods.flush, [[objectUrl], session]],
      ["flush", methods.flush, ["not a URL", session]],
      ["flush", methods.flush, [{ url: "not a URL" }, session]],
      ["flush", methods.flush, [objectUrl, {}]],
      ["login", methods.login, [actor]],
      ["login", methods.login, [{ actor: "not a URL" }]],
      ["login", methods.login, [{ state: 3 }]],
      ["logout", methods.logout, [{}]],
      ["logout", methods.logout, [session, { state: 3 }]],
      ["handleToActor", methods.handleToActor, [42]],
      ["actorToHandle", methods.actorToHandle, ["not a URL"]],
      [
        "post",
        methods.post,
        [{ value: {}, channels: [42] }, session],
      ],
      ["get", methods.get, ["not a URL", schema, { session }]],
      ["get", methods.get, [objectUrl, schema, { session: { actor: 42 } }]],
      ["get", methods.get, [objectUrl, schema, "not options"]],
      ["get", methods.get, [objectUrl, schema, { refresh: "true" }]],
      ["discover", methods.discover, [["posts"], schema, { refresh: "false" }]],
      ["continueDiscover", methods.continueDiscover, ["cursor", { refresh: null }]],
      ["delete", methods.delete, [objectUrl, {}]],
      ["discover", methods.discover, [[42], schema, { session }]],
      ["continueDiscover", methods.continueDiscover, [42, { session }]],
    ];
    const callableWrapper = wrapper as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;

    for (const [method, delegate, args] of cases) {
      expect(() => callableWrapper[method](...args), method).toThrow();
      expect(delegate, method).not.toHaveBeenCalled();
    }
  });

  it("delegates valid arguments and returns successful results unchanged", async () => {
    const { methods, wrapper, results } = createSubject();
    const postObject = {
      value: { message: "hello" },
      channels: ["posts"],
      allowed: [actor],
    };

    await expect(wrapper.flush(objectUrl, session)).resolves.toBeUndefined();
    expect(methods.flush).toHaveBeenCalledWith(objectUrl, session);

    await expect(wrapper.login({ actor })).resolves.toBeUndefined();
    await expect(wrapper.login({ actor, state: "request-1" })).resolves.toBeUndefined();
    await expect(wrapper.login()).resolves.toBeUndefined();
    await expect(wrapper.logout(session)).resolves.toBeUndefined();
    await expect(wrapper.logout(session, { state: "logout-1" })).resolves.toBeUndefined();
    await expect(wrapper.handleToActor("alice.example")).resolves.toBe(actor);
    await expect(wrapper.actorToHandle(actor)).resolves.toBe("alice.example");
    await expect(wrapper.post<{}>(postObject, session)).resolves.toBe(
      results.object,
    );
    await expect(wrapper.get(objectUrl, schema, { session, refresh: true })).resolves.toBe(
      results.object,
    );
    await expect(wrapper.get(objectUrl, true, { session, refresh: true })).resolves.toBe(
      results.object,
    );
    await expect(wrapper.delete({ url: objectUrl }, session)).resolves.toBe(
      results.object,
    );
    expect(wrapper.discover(["posts"], schema, { session, refresh: true })).toBe(
      results.discoverStream,
    );
    expect(wrapper.discover(["posts"], false, { session, refresh: true })).toBe(
      results.discoverStream,
    );
    expect(wrapper.continueDiscover("cursor", { session, refresh: true })).toBe(
      results.continueStream,
    );

    expect(methods.login).toHaveBeenCalledWith({ actor });
    expect(methods.login).toHaveBeenCalledWith({ actor, state: "request-1" });
    expect(methods.login).toHaveBeenCalledWith();
    expect(methods.logout).toHaveBeenCalledWith(session);
    expect(methods.logout).toHaveBeenCalledWith(session, { state: "logout-1" });
    expect(methods.handleToActor).toHaveBeenCalledWith("alice.example");
    expect(methods.actorToHandle).toHaveBeenCalledWith(actor);
    expect(methods.post).toHaveBeenCalledWith(postObject, session);
    expect(methods.get).toHaveBeenCalledWith(objectUrl, schema, { session, refresh: true });
    expect(methods.get).toHaveBeenCalledWith(objectUrl, true, { session, refresh: true });
    expect(methods.delete).toHaveBeenCalledWith({ url: objectUrl }, session);
    expect(methods.discover).toHaveBeenCalledWith(["posts"], schema, { session, refresh: true });
    expect(methods.discover).toHaveBeenCalledWith(["posts"], false, { session, refresh: true });
    expect(methods.continueDiscover).toHaveBeenCalledWith("cursor", { session, refresh: true });
  });

  it("exposes the implementation's session event target", () => {
    const { methods, wrapper } = createSubject();
    const listener = vi.fn();

    wrapper.sessionEvents.addEventListener("login", listener);
    methods.sessionEvents.dispatchEvent(new Event("login"));

    expect(wrapper.sessionEvents).toBe(methods.sessionEvents);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("propagates asynchronous and synchronous implementation errors", async () => {
    const { methods, wrapper } = createSubject();
    const asyncError = new Error("get failed");
    const syncError = new Error("discover failed");
    methods.get.mockRejectedValueOnce(asyncError);
    methods.discover.mockImplementationOnce(() => {
      throw syncError;
    });

    await expect(wrapper.get(objectUrl, schema, { session })).rejects.toBe(
      asyncError,
    );
    expect(() => wrapper.discover<{}>(["posts"], schema, { session })).toThrow(
      syncError,
    );
  });
});

describe("exported schemas", () => {
  it("accepts the corresponding Graffiti values", () => {
    const postObject = { value: {}, channels: ["posts"], allowed: [actor] };
    const object = { ...postObject, url: objectUrl, actor };

    expect(GraffitiPostObjectSchema.parse(postObject)).toEqual(postObject);
    expect(GraffitiObjectSchema.parse(object)).toEqual(object);
    expect(GraffitiObjectUrlSchema.parse({ url: objectUrl })).toEqual({
      url: objectUrl,
    });
    expect(GraffitiSessionSchema.parse(session)).toEqual(session);
    expect(GraffitiOptionalSessionSchema.parse(null)).toBeNull();
    expect(GraffitiJSONSchemaSchema.parse(true)).toBe(true);
    expect(GraffitiJSONSchemaSchema.parse(false)).toBe(false);
  });
});

describe("legacy read options normalization", () => {
  it("preserves options and implementation-specific session credentials", () => {
    const options = { session, futureOption: true };
    expect(normalizeGraffitiReadOptions(options)).toBe(options);
    expect(normalizeGraffitiReadOptions(session).session).toBe(session);
    expect(normalizeGraffitiReadOptions(null)).toEqual({});
    expect(normalizeGraffitiReadOptions()).toEqual({});
  });

  it("rejects malformed legacy actors instead of treating them as anonymous options", () => {
    const { methods, wrapper } = createSubject();
    // @ts-expect-error Deliberately invalid legacy session.
    expect(() => wrapper.get(objectUrl, schema, { actor: 42 })).toThrow();
    expect(methods.get).not.toHaveBeenCalled();
  });
});
