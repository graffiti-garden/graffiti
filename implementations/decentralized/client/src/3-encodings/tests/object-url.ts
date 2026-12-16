import { beforeAll, describe, expect, it } from "vitest";
import type { ObjectUrlEncoder } from "../index.js";

export const objectUrlEncoderTests = (useObjectUrlEncoder: () => ObjectUrlEncoder) => {
  describe.concurrent("Object URLs", () => {
    let urls: ObjectUrlEncoder;
    beforeAll(() => {
      urls = useObjectUrlEncoder();
    });

    it.each(["did:example:alice", "did:web:example.org%3A8443:alice"])(
      "round-trips an actor and encoded content address (%s)",
      (actor) => {
        const contentAddress = "uEiBQ2FjgmF7Mf2BBiq8MxatYf0LCVwqIQJWp6Mys0PZUXA";
        const url = urls.encode(actor, contentAddress);
        expect(useObjectUrlEncoder().decode(url)).toEqual({ actor, contentAddress });
      },
    );

    it("rejects a malformed URL", () => {
      expect(() => urls.decode("not a URL")).toThrow();
    });
  });
};
