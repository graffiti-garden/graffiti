import { channelAttestationsFixtures } from "./fixtures.js";
import { describe, expect, test } from "vitest";
import { randomString } from "@graffiti-garden/api/tests";

describe.each(channelAttestationsFixtures)("Channel Attestation Tests ($methods)", ({ create, methods }) => {
  const channelAttestations = create();

  const randomActor = () => `did:web:${randomString()}.com`;

  test("Invalid attestation method", async () => {
    const actor = randomActor();
    await expect(() =>
      channelAttestations.register("invalid-method", actor),
    ).rejects.toThrow();
  });

  for (const method of methods) {
    describe(`Attestation Method: ${method}`, () => {
      test("get method", async () => {
        const channel = randomString();
        const publicId = await channelAttestations.register(method, channel);
        const methodReturned = await channelAttestations.getMethod(publicId);
        expect(methodReturned).toEqual(method);
      });

      test("Idempotent public Ids", async () => {
        const channel = randomString();
        const publicId1 = await channelAttestations.register(method, channel);
        const publicId2 = await channelAttestations.register(method, channel);
        expect(publicId1).toEqual(publicId2);
      });

      test("Unique public ids", async () => {
        const channel1 = randomString();
        const channel2 = randomString();
        const publicId1 = await channelAttestations.register(
          method,
          channel1,
        );
        const publicId2 = await channelAttestations.register(
          method,
          channel2,
        );
        expect(publicId1).not.toEqual(publicId2);
      });

      test("Valid attestation", async () => {
        const actor = randomActor();
        const channel = randomString();
        const { attestation, channelPublicId } =
          await channelAttestations.attest(method, actor, channel);
        const isValid = await channelAttestations.validate(
          attestation,
          actor,
          channelPublicId,
        );
        expect(isValid).toBe(true);

        const channelPublicIdSeperate = await channelAttestations.register(
          method,
          channel,
        );
        expect(channelPublicId).toEqual(channelPublicIdSeperate);
      });

      test("Invalid attestation with wrong actor", async () => {
        const actor = randomActor();
        const wrongActor = randomActor();
        const channel = randomString();
        const { attestation, channelPublicId } =
          await channelAttestations.attest(method, actor, channel);
        const isValid = await channelAttestations.validate(
          attestation,
          wrongActor,
          channelPublicId,
        );
        expect(isValid).toBe(false);
      });

      test("Invalid attestation with wrong channel", async () => {
        const actor = randomActor();
        const channel = randomString();
        const wrongChannel = randomString();
        const { attestation } =
          await channelAttestations.attest(method, actor, channel);
        const wrongChannelPublicId = await channelAttestations.register(
          method,
          wrongChannel,
        );
        const isValid = await channelAttestations.validate(
          attestation,
          actor,
          wrongChannelPublicId,
        );
        expect(isValid).toBe(false);
      });
    });
  }
});
