import { afterAll, beforeAll, describe, vi } from "vitest";
import { GraffitiLocal } from "@graffiti-garden/implementation-local";
import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
  graffitiMediaTests,
} from "@graffiti-garden/api/tests";
import { GraffitiOutbox } from "./index";
import { mockCacheStorage } from "./test-utils";

// All instances share both persistent storage and an origin's Cache Storage,
// as separate components or tabs do in an application.
describe.each([0, 60_000])(
  "Graffiti conformance with %i ms grace",
  (gracePeriod) => {
    beforeAll(mockCacheStorage);
    afterAll(() => vi.unstubAllGlobals());
    const database = `graffitiDb-${crypto.randomUUID()}`;
    const cacheName = crypto.randomUUID();
    const useGraffiti = () => {
      const local = new GraffitiLocal({
        pouchDBOptions: { name: database },
        continueBuffer: 0,
      });
      return new GraffitiOutbox({
        graffiti: local,
        cacheName,
        gracePeriod,
        preparePost: local.preparePost,
        postPrepared: local.postPrepared,
      });
    };
    const alice = () => ({ actor: "did:local:alice" });
    const bob = () => ({ actor: "did:local:bob" });
    graffitiCRUDTests(useGraffiti, alice, bob);
    graffitiDiscoverTests(useGraffiti, alice, bob);
    graffitiMediaTests(useGraffiti, alice, bob);
  },
);
