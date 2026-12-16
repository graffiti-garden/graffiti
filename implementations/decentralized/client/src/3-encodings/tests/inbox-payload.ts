import { assert, beforeAll, describe, expect, it } from "vitest";
import type { InboxPayload, InboxPayloadEncoder } from "../index.js";

const objectUrl = "graffiti:actor:address";
const record = { storageBucketKey: "key", size: 80 };
const ticket = Uint8Array.of(0, 255);

const examples: Record<string, InboxPayload> = {
  "a deletion hint": { objectUrl },
  "an empty channel list and public audience": {
    objectUrl,
    record: { ...record, channels: [], allowed: null },
  },
  "a record kind and its channels": {
    objectUrl,
    record: { ...record, channels: ["b", "a"], kind: "object" },
  },
  "a private object without recipients": {
    objectUrl,
    record: { ...record, allowed: [] },
  },
  "the author's copy with one recipient": {
    objectUrl,
    record: { ...record, allowed: [{ actor: "reader", ticket }] },
  },
  "the author's tickets in recipient order": {
    objectUrl,
    record: {
      ...record,
      allowed: [
        { actor: "author", ticket: Uint8Array.of(1) },
        { actor: "reader", ticket },
      ],
    },
  },
  "a recipient's indexed ticket": {
    objectUrl,
    record: { ...record, allowed: { actor: "reader", ticket, index: 1 } },
  },
};

export const inboxPayloadEncoderTests = (
  useInboxPayloadEncoder: () => InboxPayloadEncoder,
  method: string,
) => {
  describe.concurrent(`Inbox payload (${method})`, () => {
    let inbox: InboxPayloadEncoder;
    beforeAll(() => {
      inbox = useInboxPayloadEncoder();
    });

    it.each(Object.entries(examples))("round-trips %s", (_description, payload) => {
      const bytes = inbox.encode(method, payload);
      const decoded = useInboxPayloadEncoder().decode(bytes);
      expect(decoded.objectUrl).toBe(payload.objectUrl);
      if (!payload.record) {
        expect(decoded.record).toBeUndefined();
        return;
      }

      // Channels are a set. Tickets must stay in attestation order.
      assert(decoded.record);
      const { channels, ...expected } = payload.record;
      const { channels: disclosed, ...actual } = decoded.record;
      expect(new Set(disclosed)).toEqual(new Set(channels));
      expect(actual).toEqual(expected);
    });

    it("requires a nonnegative safe integer size on stored references", () => {
      for (const size of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() =>
          inbox.encode(method, { objectUrl, record: { ...record, size } }),
        ).toThrow();
      }
      const missingSize = { objectUrl, record: { storageBucketKey: "key" } };
      // @ts-expect-error Live references require the size at compile time and at runtime.
      expect(() => inbox.encode(method, missingSize)).toThrow();
    });

    it("requires both a ticket and an index for a single recipient", () => {
      for (const allowed of [
        { actor: "reader", ticket },
        { actor: "reader", index: 1 },
      ]) {
        const incomplete = { objectUrl, record: { ...record, allowed } };
        // @ts-expect-error Incomplete recipient entries must also fail at runtime.
        expect(() => inbox.encode(method, incomplete)).toThrow();
      }
    });

    it("rejects empty, truncated and unsupported encodings", () => {
      const reference = { objectUrl, record };
      expect(() => inbox.encode("unknown-method", reference)).toThrow();
      expect(() => inbox.decode(new Uint8Array())).toThrow();
      const bytes = inbox.encode(method, reference);
      expect(() => inbox.decode(bytes.subarray(0, 1))).toThrow();
    });
  });
};
