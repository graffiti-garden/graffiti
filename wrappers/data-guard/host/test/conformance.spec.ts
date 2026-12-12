import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
  graffitiMediaTests,
} from "@graffiti-garden/api/tests";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { afterAll, expect, it, vi } from "vitest";
import { MemoryRules } from "./memory-rules.js";
import { Guard } from "../src/core/guard.js";
import { GuardedGraffiti } from "../src/core/graffiti.js";

const database = new MemoryRules();
function useGraffiti(implementation = new GraffitiLocal()) {
  const guard = new Guard(
    implementation,
    database,
    "https://example.com",
    async () => ({ allow: true, remember: false }),
  );
  return new GuardedGraffiti(implementation, guard);
}

afterAll(() => database.destroy());

const implementation = new GraffitiLocal();
const graffiti = useGraffiti(implementation);
const useSession1 = () => ({ actor: "did:example:someone" });
const useSession2 = () => ({ actor: "did:example:someoneelse" });

graffitiCRUDTests(useGraffiti, useSession1, useSession2);
graffitiDiscoverTests(useGraffiti, useSession1, useSession2);
graffitiMediaTests(useGraffiti, useSession1, useSession2);

it("includes the posting site's stamp in the draft size", async () => {
  const session = useSession1();
  const draft = { value: { attachment: new Blob(["hello"]) }, channels: [] };
  const size = await graffiti.sizeOf(draft, session);
  const posted = await graffiti.post<{}>(draft, session);
  try {
    expect(posted.value).toHaveProperty("via site");
    expect(size).toBe(await graffiti.sizeOf(posted, session));
  } finally {
    await graffiti.delete(posted, session);
  }
});

it("forwards the size limit before inspecting a private object", async () => {
  const session = useSession1();
  const posted = await graffiti.post<{}>({ value: {}, channels: [], allowed: [] }, session);
  const options = { session, maxSize: 0 };
  const notFound = new GraffitiErrorNotFound("Object not found");
  try {
    using get = vi.spyOn(implementation, "get");
    await expect(graffiti.get(posted, {}, options)).rejects.toEqual(notFound);
    expect(get).toHaveBeenCalledExactlyOnceWith(posted.url, {}, options);
  } finally {
    await graffiti.delete(posted, session);
  }
  await expect(graffiti.get(posted, {}, options)).rejects.toEqual(notFound);
});

it("forwards discovery limits to the backend on each page", async () => {
  using discover = vi.spyOn(implementation, "discover");
  using resume = vi.spyOn(implementation, "continueDiscover");
  const channels = [crypto.randomUUID()];
  for (const options of [{}, { maxSize: 0 }]) {
    const first = await graffiti.discover(channels, {}, options).next();
    if (!first.done) throw new Error("Expected an empty page");
    await graffiti.continueDiscover(first.value.cursor, options).next();
    expect(discover).toHaveBeenLastCalledWith(channels, {}, { ...options, session: undefined });
    expect(resume).toHaveBeenLastCalledWith(first.value.cursor, { ...options, session: undefined });
  }
});
