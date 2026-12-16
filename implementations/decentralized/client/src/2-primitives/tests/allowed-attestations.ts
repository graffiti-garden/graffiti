import { describe, expect, it } from "vitest";
import type { AllowedAttestations } from "../index.js";

export const allowedAttestationsTests = (
  useAllowedAttestations: () => AllowedAttestations,
  method: string,
) => {
  describe.concurrent(`Allowed attestations (${method})`, () => {
    const actor = "https://example.org/theia";

    it("rejects an unsupported method", async () => {
      await expect(
        useAllowedAttestations().attest("unknown-method", actor),
      ).rejects.toThrow();
    });

    it("lets another instance verify the ticket for the named actor only", async () => {
      const { attestation, ticket } = await useAllowedAttestations().attest(
        method,
        actor,
      );
      const verifier = useAllowedAttestations();
      expect(await verifier.validate(attestation.slice(), actor, ticket.slice())).toBe(
        true,
      );
      expect(
        await verifier.validate(attestation, "https://example.org/actors/Zoé", ticket),
      ).toBe(false);
    });

    it("issues fresh attestations and tickets that cannot be swapped", async () => {
      const issuer = useAllowedAttestations();
      const first = await issuer.attest(method, actor);
      const second = await issuer.attest(method, actor);
      expect(first.attestation).not.toEqual(second.attestation);
      expect(first.ticket).not.toEqual(second.ticket);
      expect(await issuer.validate(first.attestation, actor, second.ticket)).toBe(
        false,
      );
    });

    it("rejects an attestation without a method", async () => {
      const { ticket } = await useAllowedAttestations().attest(method, actor);
      await expect(
        useAllowedAttestations().validate(new Uint8Array(), actor, ticket),
      ).rejects.toThrow();
    });
  });
};
