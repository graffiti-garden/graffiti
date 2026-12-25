import { describe, expect, it } from "vitest";
import type { Inboxes } from "../index.js";
import { inboxTests } from "./inbox-query.js";
import { randomIndex } from "./utils.js";

export const sharedInboxTests = (
  useInboxes: () => Pick<Inboxes, "send" | "query" | "getMessage" | "pin" | "unpin">,
  endpoint: string,
  token: string,
  otherToken: string,
) => {
  describe("Shared inbox", () => {
    inboxTests(useInboxes, endpoint, token);

    it("returns the same message ID and payload to both readers", async () => {
      const inboxes = useInboxes();
      const index = randomIndex();
      const payload = Uint8Array.of(0, 128, 255);
      const messageId = await inboxes.send(endpoint, index, payload);
      const query = { url: index.url, schema: {} };
      for (const reader of [token, otherToken]) {
        const entries = await Array.fromAsync(
          inboxes.query(endpoint, query, { token: reader }),
        );
        expect(entries).toContainEqual(expect.objectContaining({ messageId, payload }));
      }
    });
  });
};
