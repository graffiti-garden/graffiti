import { describe, expect, test } from "vitest";
import { isChannelMaskSalt, maskChannels, matchChannels } from "./3-channel-attestations";

export function channelAttestationTests() {
  describe("channel commitments", () => {
    test("open only a known channel for the authenticated actor", async () => {
      const actor = "did:web:writer.example";
      const channels = ["known", "undisclosed"];
      const first = await maskChannels(actor, channels);
      const second = await maskChannels(actor, channels);

      expect(first.salt).not.toEqual(second.salt);
      expect(first.commitments).not.toEqual(second.commitments);
      expect(await matchChannels(first, actor, ["unrelated", "known"])).toEqual(["known"]);
      expect(await matchChannels(first, "did:web:other.example", channels)).toEqual([]);
    });

    test("rejects an unknown method, malformed salt, or signature-era nonce", async () => {
      const mask = await maskChannels("actor", []);
      expect(isChannelMaskSalt(mask.salt)).toBe(true);
      for (const salt of [new Uint8Array(32), mask.salt.slice(0, -1), new Uint8Array(mask.salt.length)]) {
        await expect(matchChannels({ ...mask, salt }, "actor", [])).rejects.toThrow();
      }
    });
  });
}
