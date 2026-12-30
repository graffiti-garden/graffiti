import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { effectScope, ref, type EffectScope } from "vue";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { GraffitiSynchronize } from "@graffiti-garden/wrapper-synchronize";
import * as globals from "../src/globals";
import { useGraffitiGet } from "../src/composables/get";

let scope: EffectScope;
beforeEach(() => { scope = effectScope(); });
afterEach(() => { scope.stop(); vi.restoreAllMocks(); });

it("allows the initial object cache hit but explicitly refreshes on poll", async () => {
  const graffiti = new GraffitiSynchronize(new GraffitiLocal());
  const get = vi.spyOn(graffiti, "get").mockResolvedValue({
    url: "url", actor: "did:example:owner", channels: [], value: {},
  });
  vi.spyOn(globals, "useGraffitiSynchronize").mockReturnValue(graffiti);
  const result = scope.run(() => useGraffitiGet("url", {}))!;
  await result.poll();
  expect(get).toHaveBeenLastCalledWith("url", {}, { session: undefined, refresh: undefined });
  await result.poll();
  expect(get).toHaveBeenLastCalledWith("url", {}, { session: undefined, refresh: true });
});

it("reacts to the refresh option on object reads", async () => {
  const graffiti = new GraffitiSynchronize(new GraffitiLocal());
  const get = vi.spyOn(graffiti, "get").mockResolvedValue({
    url: "url", actor: "did:example:owner", channels: [], value: {},
  });
  vi.spyOn(globals, "useGraffitiSynchronize").mockReturnValue(graffiti);
  const refresh = ref(false);
  scope.run(() => {
    useGraffitiGet("url", {}, { refresh });
  });
  await vi.waitFor(() => {
    expect(get).toHaveBeenLastCalledWith("url", {}, { session: undefined, refresh: false });
  });
  refresh.value = true;
  await vi.waitFor(() => {
    expect(get).toHaveBeenLastCalledWith("url", {}, { session: undefined, refresh: true });
  });
});
