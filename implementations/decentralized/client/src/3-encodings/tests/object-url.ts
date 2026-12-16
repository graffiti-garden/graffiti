import { beforeAll, describe, expect, it } from "vitest";
import type { ObjectUrlEncoder } from "../index.js";

export const objectUrlEncoderTests = (useObjectUrlEncoder: () => ObjectUrlEncoder) => {
  describe.concurrent("Object URLs", () => {
    let urls: ObjectUrlEncoder;
    beforeAll(() => {
      urls = useObjectUrlEncoder();
    });

    it.each([
      "did:example:alice",
      "did:example:a!b~c",
      "did:example:alice/room?name=a%20b",
      "did:example:someone👻",
    ])("round-trips an actor and content address (%s)", (actor) => {
      const contentAddress = "address:/!~%#😀";
      const url = urls.encode(actor, contentAddress);
      expect(useObjectUrlEncoder().decode(url)).toEqual({
        actor,
        contentAddress,
      });
    });

    it("rejects a malformed URL", () => {
      expect(() => urls.decode("not a URL")).toThrow();
    });
  });
};
