import { allowedAttestationsFixtures } from "./fixtures.js";
import { describe, expect, test } from "vitest";
import { randomString } from "@graffiti-garden/api/tests";

describe.each(allowedAttestationsFixtures)("Allowed Attestation Tests ($methods)", ({ create, methods }) => {
  const allowedAttestations = create();

  const randomActor = () => `did:web:${randomString()}.com`;

  test("Invalid attestation method", async () => {
    const actor = randomActor();
    await expect(() =>
      allowedAttestations.attest("invalid-method", actor),
    ).rejects.toThrow();
  });

  for (const method of methods) {
    describe(`Attestation Method: ${method}`, () => {
      test("Valid attestation", async () => {
        const actor = randomActor();
        const { attestation, ticket } = await allowedAttestations.attest(
          method,
          actor,
        );
        const isValid = await allowedAttestations.validate(
          attestation,
          actor,
          ticket,
        );
        expect(isValid).toBe(true);
      });

      test("Wrong actor", async () => {
        const actor = randomActor();
        const { attestation, ticket } = await allowedAttestations.attest(
          method,
          actor,
        );
        const otherActor = randomActor();
        const isValid = await allowedAttestations.validate(
          attestation,
          otherActor,
          ticket,
        );
        expect(isValid).toBe(false);
      });

      test("Wrong ticket", async () => {
        const actor = randomActor();
        const { attestation: attestation1, ticket: ticket1 } =
          await allowedAttestations.attest(method, actor);
        const { attestation: attestation2, ticket: ticket2 } =
          await allowedAttestations.attest(method, actor);
        const isValid1 = await allowedAttestations.validate(
          attestation1,
          actor,
          ticket2,
        );
        const isValid2 = await allowedAttestations.validate(
          attestation2,
          actor,
          ticket1,
        );
        expect(isValid1).toBe(false);
        expect(isValid2).toBe(false);
      });
    });
  }
});
