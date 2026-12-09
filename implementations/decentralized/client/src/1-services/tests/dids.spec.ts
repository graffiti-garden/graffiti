import { describe, expect, test } from "vitest";
import { didFixtures } from "./fixtures.js";

describe.each(didFixtures)("DecentralizedIdentifiers ($name)", ({ useAdapter, examples }) => {
  const dids = useAdapter();

  test("invalid method", async () => {
    await expect(dids.resolve("did:invalid:12345")).rejects.toThrowError();
  });

  for (const { method, did } of examples) {
    test(method, async () => {
      const result = await dids.resolve(did);
      expect(result).toHaveProperty("id", did);
    });
  }
});
