import { beforeAll, describe, expect, it } from "vitest";
import type { Inboxes } from "../index.js";
import { randomIndex, readMessages } from "./utils.js";

export const inboxTests = (
  useInboxes: () => Pick<Inboxes, "send" | "query" | "getMessage" | "pin" | "unpin">,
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

      // The inbox may approximate the schema but must include every match.
      for (const query of [
        { url: index.url, schema: {} },
        { channels: [crypto.randomUUID(), channel], schema: {} },
        { channels: [channel], schema },
      ]) {
        const matches = await Array.fromAsync(
          inboxes.query(endpoint, query, { token }),
        );
        const match = matches.find((item) => item.messageId === messageId);
        expect(match?.payload).toEqual(payload);
        if (match?.pinnedByMe !== undefined) {
          expect(match.pinnedByMe).toBeTypeOf("boolean");
        }
      }
    });

    it("returns the original payload whenever a message is available by ID", async () => {
      const index = randomIndex();
      const payload = Uint8Array.of(1, 2, 3);
      const messageId = await inboxes.send(endpoint, index, payload);
      const check = async () => {
        const message = await inboxes.getMessage(endpoint, messageId, { token });
        if (message !== undefined) expect(message).toMatchObject({ messageId, payload });
      };
      await check();
      await readMessages(
        inboxes.query(endpoint, { url: index.url, schema: {} }, { token }),
      );
      await check();
    });

    it("distinguishes a post's URL from a channel named after it", async () => {
      const post = randomIndex();
      const reply = { ...randomIndex(), channels: [post.url] };
      const postId = await inboxes.send(endpoint, post, Uint8Array.of(1));
      const replyId = await inboxes.send(endpoint, reply, Uint8Array.of(2));

      const byUrl = await Array.fromAsync(
        inboxes.query(endpoint, { url: post.url, schema: {} }, { token }),
      );
      const byChannel = await Array.fromAsync(
        inboxes.query(endpoint, { channels: [post.url], schema: {} }, { token }),
      );
      expect(new Set(byUrl.map((item) => item.messageId))).toEqual(new Set([postId]));
      expect(new Set(byChannel.map((item) => item.messageId))).toEqual(new Set([replyId]));
    });

    it("accepts repeated pin and unpin requests for the same message", async () => {
      const id = await inboxes.send(endpoint, randomIndex(), Uint8Array.of(0, 255));
      // Retention is best effort. A query may omit the pin status or report an old one.
      await inboxes.pin(endpoint, id, token);
      await inboxes.pin(endpoint, id, token);
      await inboxes.unpin(endpoint, id, token);
      await inboxes.unpin(endpoint, id, token);
    });

    it.each([true, false])(
      "resumes a query for new arrivals (no initial match: %s)",
      async (empty) => {
        const index = randomIndex();
        const query = { url: index.url, schema: {} };
        const first = empty
          ? undefined
          : await inboxes.send(endpoint, index, Uint8Array.of(42));
        const initial = await readMessages(inboxes.query(endpoint, query, { token }));
        if (first !== undefined)
          expect(initial.messages.map((item) => item.messageId)).toContain(first);

        const unrelated = await inboxes.send(endpoint, randomIndex(), Uint8Array.of(0));
        const second = await inboxes.send(endpoint, index, Uint8Array.of(43));
        const next = await readMessages(
          inboxes.query(endpoint, { cursor: initial.cursor }, { token }),
        );
        const ids = next.messages.map((item) => item.messageId);
        expect(ids).not.toContain(unrelated);
        if (first !== undefined) expect(ids).not.toContain(first);
        expect(next.messages).toContainEqual(
          expect.objectContaining({ messageId: second, payload: Uint8Array.of(43) }),
        );
        expect(next.cursor).toBeTypeOf("string");
      },
    );
  });
};
