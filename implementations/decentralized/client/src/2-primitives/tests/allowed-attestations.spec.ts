import { describe, expect, test } from "vitest";
import { allowedAttestationsFixtures } from "./fixtures.js";

describe.each(allowedAttestationsFixtures)("Allowed attestations ($methods)", ({ create, methods }) => {
  const actor = "https://example.org/theia";

  test("rejects an unsupported method", async () => {
    await expect(create().attest("unknown-method", actor)).rejects.toThrow();
  });

  describe.each(methods)("%s", method => {
    test("another instance can verify the attestation for the named actor only", async () => {
      const { attestation, ticket } = await create().attest(method, actor);
      const verifier = create();
      expect(await verifier.validate(attestation.slice(), actor, ticket.slice())).toBe(true);
      expect(await verifier.validate(attestation, "https://example.org/actors/Zoé", ticket)).toBe(false);
    });

    test("attesting the same actor twice gives fresh attestations and tickets that cannot be swapped", async () => {
      const issuer = create();
      const first = await issuer.attest(method, actor);
      const second = await issuer.attest(method, actor);
      expect(first.attestation).not.toEqual(second.attestation);
      expect(first.ticket).not.toEqual(second.ticket);
      expect(await create().validate(first.attestation, actor, second.ticket)).toBe(false);
    });

    test("rejects a ticket without a method", async () => {
      const { attestation } = await create().attest(method, actor);
      await expect(create().validate(attestation, actor, new Uint8Array())).rejects.toThrow();
    });
  });
});
