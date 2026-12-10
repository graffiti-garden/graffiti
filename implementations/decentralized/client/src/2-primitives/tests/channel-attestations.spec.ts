import { channelAttestationsFixtures } from "./fixtures.js";
import { describe, expect, test } from "vitest";

describe.each(channelAttestationsFixtures)("Channel attestations ($methods)", ({ create, methods }) => {
  test("rejects an unsupported method", async () => {
    await expect(create().attest("unknown-method", "alice", [])).rejects.toThrow();
  });

  test("rejects an attestation without a method, even with no candidates", async () => {
    await expect(create().match(new Uint8Array(), "alice", [])).rejects.toThrow();
  });

  describe.each(methods)("%s", method => {
    test("matches only the queried channels for the recorded actor", async () => {
      const a = "photos/🌱", b = "photos/🌿";
      const mask = await create().attest(method, "alice", [a, b, a]);
      expect(new Set(await create().match(mask, "alice", [b, "absent", a]))).toEqual(new Set([a, b]));
      expect(new Set(await create().match(mask, "alice", [b, "absent", b]))).toEqual(new Set([b]));
      expect(await create().match(mask, "bob", [a, b])).toEqual([]);
      expect(await create().match(mask, "alice", [])).toEqual([]);
    });

    test("actor and channel names are matched separately", async () => {
      const mask = await create().attest(method, "did:example:a", ["bc"]);
      expect(await create().match(mask, "did:example:ab", ["c"])).toEqual([]);
    });

    test("attesting the same channels twice gives independent masks", async () => {
      const primitive = create();
      const [first, second] = await Promise.all([1, 2].map(() => primitive.attest(method, "alice", ["same"])));
      expect(first).not.toEqual(second);
      for (const mask of [first, second]) {
        expect(new Set(await create().match(mask.slice(), "alice", ["same"]))).toEqual(new Set(["same"]));
      }
    });

    test("an empty channel list matches nothing", async () => {
      const primitive = create();
      expect(await primitive.match(await primitive.attest(method, "alice", []), "alice", ["a"])).toEqual([]);
    });
  });
});
