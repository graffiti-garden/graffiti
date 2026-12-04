import { afterAll, expect, test } from "vitest";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import { graffitiCRUDTests, graffitiDiscoverTests, graffitiMediaTests } from "@graffiti-garden/api/tests";
import { GraffitiRealtime } from "../src/index.js";
import { testServers } from "./options.js";

// The unchanged API suites, with real WebRTC and Nostr enabled. The browser's
// temporary profile owns the Local database; no replacement Graffiti is used.
const name = `realtime-conformance-${crypto.randomUUID()}`;
const graffiti = new GraffitiRealtime(new GraffitiLocal({ pouchDBOptions: { name }, continueBuffer: 0 }), testServers);
const useGraffiti = () => graffiti;
const alice = () => ({ actor: "did:example:alice" });
const bob = () => ({ actor: "did:example:bob" });
graffitiCRUDTests(useGraffiti, alice, bob);
graffitiDiscoverTests(useGraffiti, alice, bob);
graffitiMediaTests(useGraffiti, alice, bob);
afterAll(async () => {
  // Guard against accidentally running these suites only through the fallback.
  expect([...Reflect.get(graffiti, "connections").values()].some(subscription => subscription.room)).toBe(true);
  await graffiti.close();
});


test("empty channel names can also activate realtime", async () => {
  const graffiti = useGraffiti();
  for (let i = 0; i < 2; i++) {
    const results = [];
    for await (const entry of graffiti.discover([""], {})) results.push(entry);
    expect(results).toEqual([]);
  }
  expect(Reflect.get(graffiti, "connections").get("").room).toBeDefined();
});
