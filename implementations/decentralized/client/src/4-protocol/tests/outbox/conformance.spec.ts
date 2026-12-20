import { afterAll, beforeAll, describe, vi } from "vitest";
import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
  graffitiMediaTests,
} from "@graffiti-garden/api/tests";
import { mockCacheStorage } from "../../../0-shared/tests/mock-cache-storage.js";
import { decentralizedSharedInbox } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { GraffitiDecentralized } from "../../index.js";
import { useProtocolTestEnvironment } from "../environment.js";

describe.each([0, 60_000])("outbox with %i ms grace", (gracePeriod) => {
  beforeAll(() => {
    mockCacheStorage();
  });
  afterAll(() => vi.unstubAllGlobals());
  const { sessions } = useProtocolTestEnvironment();
  const create = () =>
    new GraffitiDecentralized({
      defaultInboxEndpoints: [decentralizedSharedInbox],
      gracePeriod,
    });
  const alice = () => sessions[0];
  const bob = () => sessions[1];

  graffitiCRUDTests(create, alice, bob);
  graffitiMediaTests(create, alice, bob);
  graffitiDiscoverTests(create, alice, bob);
});
