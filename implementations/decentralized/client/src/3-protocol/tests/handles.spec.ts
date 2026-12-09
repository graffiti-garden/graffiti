import { decentralizedTestUsers, useCloudflareTestEnvironment } from "../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { describe, expect, test } from "vitest";
import { Handles } from "../src/handles.js";
import { DecentralizedIdentifiers } from "../../1-services/src/dids/did-web-plc/index.js";

describe("Handles", async () => {
  useCloudflareTestEnvironment();
  const { handle } = decentralizedTestUsers[0];
  const handles = new Handles({
    dids: new DecentralizedIdentifiers(),
  });

  test("handleToActor and actorToHandle", async () => {
    const actor = await handles.handleToActor(handle);
    const resolvedHandle = await handles.actorToHandle(actor);
    expect(resolvedHandle).toBe(handle);
  });

  test("actorToHandle uses the first did:web alias", async () => {
    const actor = "did:plc:example";
    const handleDid = "did:web:alice.example";
    const dids = {
      resolve: async (did: string) => did === actor
        ? { alsoKnownAs: ["at://alice.example", handleDid, "did:web:other.example"] }
        : { alsoKnownAs: [actor] },
    } as DecentralizedIdentifiers;
    expect(await new Handles({ dids }).actorToHandle(actor)).toBe("alice.example");
  });

});
