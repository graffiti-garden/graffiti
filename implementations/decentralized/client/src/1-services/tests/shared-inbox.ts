import { beforeAll, describe, expect, it } from "vitest";
import type { Inboxes } from "../index.js";
import { inboxTests } from "./inbox-query.js";
import { randomIndex } from "./utils.js";

export const sharedInboxTests = (
  useInboxes: () => Pick<Inboxes, "send" | "query" | "pin" | "unpin">,
  endpoint: string,
  token: string,
  otherToken: string,
) => {
  describe("Shared inbox", () => {
    inboxTests(useInboxes, endpoint, token);

    let inboxes: ReturnType<typeof useInboxes>;
    beforeAll(() => {
      inboxes = useInboxes();
    });

    it("reports each reader's own pins independently", async () => {
      const index = randomIndex();
      const payload = Uint8Array.of(0, 128, 255);
      const messageId = await inboxes.send(endpoint, index, payload);
      const pinnedBy = async (token: string) => {
        const query = inboxes.query(
          endpoint,
          { channels: [...index.channels, crypto.randomUUID()], schema: {} },
          { token },
        );
        const entries = await Array.fromAsync(query);
        return entries.find((item) => item.messageId === messageId)?.pinnedByMe;
      };

      await inboxes.pin(endpoint, messageId, token);
      await expect.poll(() => pinnedBy(token)).toBe(true);
      expect(await pinnedBy(otherToken)).toBe(false);

      await inboxes.pin(endpoint, messageId, otherToken);
      await expect.poll(() => pinnedBy(otherToken)).toBe(true);
      await inboxes.unpin(endpoint, messageId, token);
      await expect.poll(() => pinnedBy(token)).toBe(false);
      expect(await pinnedBy(otherToken)).toBe(true);
      await inboxes.unpin(endpoint, messageId, otherToken);
    });
  });
};
