import { beforeAll, describe, expect, it } from "vitest";
import type { Inboxes } from "../index.js";
import { randomIndex, readMessages } from "./utils.js";

export const inboxTests = (
  useInboxes: () => Pick<Inboxes, "send" | "query" | "pin" | "unpin">,
  endpoint: string,
  token: string,
) => {
  describe.concurrent("Inbox messages", () => {
    let inboxes: ReturnType<typeof useInboxes>;
    beforeAll(() => {
      inboxes = useInboxes();
    });

    it("finds a message by URL or any matching channel", async () => {
      const index = randomIndex();
      const [channel] = index.channels;
      const payload = Uint8Array.of(255, 0);
      const messageId = await inboxes.send(endpoint, index, payload);
      const schema = {
        properties: {
          channels: { contains: { const: channel } },
          value: { required: ["example"] },
        },
      } as const;

      // Inboxes can return extra candidates. Every true match must be present.
      for (const query of [
        { url: index.url, schema: {} },
        { channels: [crypto.randomUUID(), channel], schema: {} },
        { channels: [channel], schema },
      ]) {
        const matches = await Array.fromAsync(
          inboxes.query(endpoint, query, { token }),
        );
        expect(matches).toContainEqual({ messageId, payload, pinnedByMe: false });
      }
    });

    it("pins and unpins a message idempotently", async ({ expect }) => {
      const index = randomIndex();
      const payload = Uint8Array.of(0, 255);
      const id = await inboxes.send(endpoint, index, payload);
      // Include a new channel each time so a replay cannot hide a change.
      const readPin = async () => {
        const messages = await Array.fromAsync(
          inboxes.query(
            endpoint,
            { channels: [...index.channels, crypto.randomUUID()], schema: {} },
            { token },
          ),
        );
        return messages.find((item) => item.messageId === id)?.pinnedByMe;
      };
      await inboxes.pin(endpoint, id, token);
      await inboxes.pin(endpoint, id, token);
      await expect.poll(readPin).toBe(true);

      await inboxes.unpin(endpoint, id, token);
      await inboxes.unpin(endpoint, id, token);
      // The inbox can discard a message after its last pin is removed.
      await expect.poll(readPin).not.toBe(true);
    });

    it("records a retention request even if the message has already disappeared", async () => {
      const missing = crypto.randomUUID();
      await expect(inboxes.pin(endpoint, missing, token)).resolves.toBeUndefined();
      await expect(inboxes.unpin(endpoint, missing, token)).resolves.toBeUndefined();
    });

    it.each([true, false])(
      "resumes with only new arrivals (initially empty: %s)",
      async (empty) => {
        const index = randomIndex();
        const query = { url: index.url, schema: {} };
        const first = empty
          ? undefined
          : await inboxes.send(endpoint, index, Uint8Array.of(42));
        const initial = await readMessages(inboxes.query(endpoint, query, { token }));
        const seen = new Set(initial.messages.map((item) => item.messageId));
        if (first !== undefined) expect(seen.has(first)).toBe(true);

        const second = await inboxes.send(endpoint, index, Uint8Array.of(43));
        const next = await readMessages(
          inboxes.query(endpoint, { cursor: initial.cursor }, { token }),
        );
        expect(next.messages.some((item) => seen.has(item.messageId))).toBe(false);
        expect(next.messages).toContainEqual({
          messageId: second,
          payload: Uint8Array.of(43),
          pinnedByMe: false,
        });
        expect(next.cursor).toBeTypeOf("string");
      },
    );
  });
};
