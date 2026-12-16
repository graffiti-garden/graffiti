import { assert, describe, expect, it } from "vitest";
import type { AccountProviders } from "../index.js";

export const accountProvidersTests = (
  useAccountProviders: () => AccountProviders,
  providerEndpoint: string,
  completeRedirect?: (
    redirect: URL,
    action: "create" | "choose",
  ) => void | Promise<void>,
) => {
  describe("Account providers", () => {
    it("ignores an unknown request", async () => {
      await expect(
        useAccountProviders().readCallback(crypto.randomUUID()),
      ).resolves.toBeUndefined();
    });

    it.each(["create", "choose"] as const)(
      "returns the actor after %s",
      async (action) => {
        const provider = useAccountProviders();
        const result = await provider[action](providerEndpoint);
        if ("actor" in result) {
          expect(result.actor).toMatch(/^did:/);
          return;
        }

        const { redirect, requestId } = result;
        expect(redirect).toBeInstanceOf(URL);
        expect(requestId).toBeTypeOf("string");
        assert(completeRedirect, "Supply a way to complete this provider's redirect");
        await completeRedirect(redirect, action);

        const resumed = useAccountProviders();
        await expect(
          resumed.readCallback(crypto.randomUUID()),
        ).resolves.toBeUndefined();
        expect(await resumed.readCallback(requestId)).toMatch(/^did:/);
        await expect(resumed.readCallback(requestId)).resolves.toBeUndefined();
      },
    );
  });
};
