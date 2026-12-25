import { beforeAll, describe, expect, it } from "vitest";
import type { DecentralizedIdentifiers } from "../index.js";

export const decentralizedIdentifiersTests = (
  useDecentralizedIdentifiers: () => DecentralizedIdentifiers,
  identifiers: readonly string[],
  unresolvable: readonly string[],
) => {
  describe.concurrent("Decentralized identifiers", () => {
    let dids: DecentralizedIdentifiers;
    beforeAll(() => {
      dids = useDecentralizedIdentifiers();
    });

    it.each(identifiers)("resolves %s to its own document", async (did) => {
      expect((await dids.resolve(did)).id).toBe(did);
    });

    it.each(unresolvable)(
      "reports an unresolved DID as a resolution failure (%s)",
      async (did) => {
        await expect(dids.resolve(did)).rejects.toThrow();
      },
    );
  });
};
