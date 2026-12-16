import { beforeAll, describe, expect, it } from "vitest";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import type { DecentralizedIdentifiers } from "../index.js";

export const decentralizedIdentifiersTests = (
  useDecentralizedIdentifiers: () => DecentralizedIdentifiers,
  identifiers: readonly string[],
  missing: string,
) => {
  describe.concurrent("Decentralized identifiers", () => {
    let dids: DecentralizedIdentifiers;
    beforeAll(() => {
      dids = useDecentralizedIdentifiers();
    });

    it.each(identifiers)("resolves %s to its own document", async (did) => {
      expect((await dids.resolve(did)).id).toBe(did);
    });

    it.each(["did:invalid:12345", missing])(
      "reports an unresolved DID as a resolution failure (%s)",
      async (did) => {
        const lookup = dids.resolve(did);
        await expect(lookup).rejects.toBeInstanceOf(Error);
        await expect(lookup).rejects.not.toBeInstanceOf(GraffitiErrorNotFound);
      },
    );
  });
};
