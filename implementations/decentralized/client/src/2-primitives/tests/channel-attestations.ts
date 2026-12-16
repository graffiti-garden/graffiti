import { describe, expect, it } from "vitest";
import type { ChannelAttestations } from "../index.js";

export const channelAttestationsTests = (
  useChannelAttestations: () => ChannelAttestations,
  method: string,
) => {
  describe.concurrent(`Channel attestations (${method})`, () => {
    it("rejects an unsupported method", async () => {
      await expect(
        useChannelAttestations().attest("unknown-method", "alice", []),
      ).rejects.toThrow();
    });

    it("rejects an attestation without a method, even with no candidates", async () => {
      await expect(
        useChannelAttestations().match(new Uint8Array(), "alice", []),
      ).rejects.toThrow();
    });

    it("matches only the requested channels for the recorded actor", async () => {
      const a = "photos/🌱";
      const b = "photos/🌿";
      const attestation = await useChannelAttestations().attest(method, "alice", [a, b, a]);
      const reader = useChannelAttestations();
      const match = async (actor: string, candidates: string[]) => {
        const { channels, complete } = await reader.match(attestation, actor, candidates);
        return { channels: new Set(channels), complete };
      };

      expect(await match("alice", [b, "absent", a])).toEqual({
        channels: new Set([a, b]),
        complete: true,
      });
      expect(await match("alice", [b, "absent", b])).toEqual({
        channels: new Set([b]),
        complete: false,
      });
      const none = { channels: new Set(), complete: false };
      expect(await match("bob", [a, b])).toEqual(none);
      expect(await match("alice", [])).toEqual(none);
    });

    it("matches the actor and channel names separately", async () => {
      const attestation = await useChannelAttestations().attest(method, "did:example:a", [
        "bc",
      ]);
      expect(
        await useChannelAttestations().match(attestation, "did:example:ab", ["c"]),
      ).toEqual({ channels: [], complete: false });
    });

    it("produces independent attestations for the same channels", async () => {
      const issuer = useChannelAttestations();
      const first = await issuer.attest(method, "alice", ["same"]);
      const second = await issuer.attest(method, "alice", ["same"]);
      expect(first).not.toEqual(second);
      for (const attestation of [first, second]) {
        const matches = await useChannelAttestations().match(attestation.slice(), "alice", [
          "same",
        ]);
        expect(new Set(matches.channels)).toEqual(new Set(["same"]));
        expect(matches.complete).toBe(true);
      }
    });

    it("matches nothing for an empty channel list", async () => {
      const attestation = await useChannelAttestations().attest(method, "alice", []);
      const expected = { channels: [], complete: true };
      expect(await useChannelAttestations().match(attestation, "alice", ["a"])).toEqual(
        expected,
      );
      expect(await useChannelAttestations().match(attestation, "alice", [])).toEqual(expected);
    });
  });
};
