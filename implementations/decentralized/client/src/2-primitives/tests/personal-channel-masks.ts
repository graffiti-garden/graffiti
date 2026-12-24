import { describe, expect, it } from "vitest";
import type { PersonalChannelMasks } from "../index.js";

export const personalChannelMasksTests = (
  usePersonalChannelMasks: () => PersonalChannelMasks,
  method: string,
) => {
  describe.concurrent(`Personal channel masks (${method})`, () => {
    it("rejects an unsupported method", async () => {
      await expect(
        usePersonalChannelMasks().mask("unknown-method", "alice", "garden"),
      ).rejects.toThrow();
    });

    it("rejects a mask without a method", async () => {
      await expect(
        usePersonalChannelMasks().getMethod(new Uint8Array()),
      ).rejects.toThrow();
    });

    it("identifies the method from a mask produced by another instance", async () => {
      const mask = await usePersonalChannelMasks().mask(method, "alice", "garden");
      expect(await usePersonalChannelMasks().getMethod(mask.slice())).toBe(method);
    });

    it("lets sender and recipient derive the same identifier independently", async () => {
      const mask = await usePersonalChannelMasks().mask(method, "alice", "garden/🌱");
      const reader = usePersonalChannelMasks();
      expect(await reader.mask(method, "alice", "garden/🌱")).toEqual(mask);
      expect(await reader.mask(method, "bob", "garden/🌱")).not.toEqual(mask);
      expect(await reader.mask(method, "alice", "garden/🌿")).not.toEqual(mask);
    });

    it("distinguishes empty channels and trailing null characters", async () => {
      const masks = usePersonalChannelMasks();
      const mask = (channel: string) => masks.mask(method, "alice", channel);
      expect(await mask("")).not.toEqual(await mask("\0"));
      expect(await mask("garden")).not.toEqual(await mask("garden\0"));
    });
  });
};
