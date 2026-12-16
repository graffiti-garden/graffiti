import { assert, beforeAll, describe, expect, it } from "vitest";
import type { Inboxes } from "../index.js";
import { inboxTests } from "./inbox-query.js";
import { randomIndex, readMessages } from "./utils.js";

export const personalInboxTests = (
  useInboxes: () => Inboxes,
  endpoint: string,
  token: string,
) => {
  describe("Personal inbox", () => {
    inboxTests(useInboxes, endpoint, token);

    let inboxes: Inboxes;
    beforeAll(() => {
      inboxes = useInboxes();
    });

    it("exports the original channels, payload and owner's pin status", async () => {
      const index = randomIndex();
      index.channels.push(crypto.randomUUID());
      const payload = Uint8Array.of(0, 128, 255);
      const messageId = await inboxes.send(endpoint, index, payload);
      const messages = await Array.fromAsync(inboxes.export(endpoint, token));
      const entry = messages.find((item) => item.messageId === messageId);
      assert(entry);
      expect(entry.payload).toEqual(payload);
      expect(new Set(entry.channels)).toEqual(new Set(index.channels));
      expect(entry.pinnedByMe).toBeTypeOf("boolean");
    });

    it("resumes an export without replaying changes to pins", async () => {
      const first = await inboxes.send(endpoint, randomIndex(), Uint8Array.of(1));
      const initial = await readMessages(inboxes.export(endpoint, token));
      expect(initial.messages.map((item) => item.messageId)).toContain(first);

      await inboxes.pin(endpoint, first, token);
      try {
        const payload = Uint8Array.of(2);
        const second = await inboxes.send(endpoint, randomIndex(), payload);
        const next = await Array.fromAsync(
          inboxes.export(endpoint, token, initial.cursor),
        );
        expect(next.map((item) => item.messageId)).not.toContain(first);
        expect(next).toContainEqual(
          expect.objectContaining({ messageId: second, payload }),
        );
      } finally {
        await inboxes.unpin(endpoint, first, token);
      }
    });
  });
};
