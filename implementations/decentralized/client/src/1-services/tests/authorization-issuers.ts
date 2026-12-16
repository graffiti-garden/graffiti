import { assert, describe, expect, it } from "vitest";
import type { AuthorizationIssuers } from "../index.js";

export const authorizationIssuersTests = (
  useAuthorizationIssuers: () => AuthorizationIssuers,
  issuerEndpoint: string,
  serviceEndpoints: string[],
  approveRedirect?: (redirect: URL) => void | Promise<void>,
) => {
  describe("Authorization issuers", () => {
    it("ignores an unknown request", async () => {
      await expect(
        useAuthorizationIssuers().readCallback(crypto.randomUUID()),
      ).resolves.toBeUndefined();
    });

    it("issues a token for the requested services and accepts its revocation", async () => {
      const issuer = useAuthorizationIssuers();
      const result = await issuer.authorize(issuerEndpoint, serviceEndpoints);
      let token: string | undefined;
      if ("token" in result) {
        token = result.token;
      } else {
        const { redirect, requestId } = result;
        expect(redirect).toBeInstanceOf(URL);
        expect(requestId).toBeTruthy();
        assert(approveRedirect, "Supply a way to approve this issuer's redirect");
        await approveRedirect(redirect);

        const resumed = useAuthorizationIssuers();
        await expect(
          resumed.readCallback(crypto.randomUUID()),
        ).resolves.toBeUndefined();
        token = await resumed.readCallback(requestId);
        await expect(resumed.readCallback(requestId)).resolves.toBeUndefined();
      }

      assert(typeof token === "string" && token.length > 0);
      await expect(issuer.revoke(issuerEndpoint, token)).resolves.toBeUndefined();
    });
  });
};
