import { beforeAll, describe, expect, it } from "vitest";
import type { InboxPayload, InboxPayloadEncoder } from "../index.js";

const objectUrl = "graffiti:actor:address";
const storageReference = { key: "key", size: 80 };
const ticket = Uint8Array.of(0, 255);

const examples: Record<string, InboxPayload> = {
  "a deletion hint": { objectUrl },
  "a storage reference with no disclosures": { objectUrl, storageReference },
  "an empty channel list and public audience": {
    objectUrl,
    storageReference,
    channels: [],
    allowed: null,
  },
  "the storage record's kind and disclosed channels": {
    objectUrl,
    storageReference,
    channels: ["b", "a"],
    kind: "object",
  },
  "a private object without recipients": {
    objectUrl,
    storageReference,
    allowed: [],
  },
  "the author's copy with one recipient": {
    objectUrl,
    storageReference,
    allowed: [{ actor: "reader", ticket }],
  },
  "the author's tickets in recipient order": {
    objectUrl,
    storageReference,
    allowed: [
      { actor: "author", ticket: Uint8Array.of(1) },
      { actor: "reader", ticket },
    ],
  },
  "a recipient's indexed ticket": {
    objectUrl,
    storageReference,
    allowed: { actor: "reader", ticket, index: 1 },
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
      if (!payload.storageReference) {
        expect(decoded).toEqual({ objectUrl: payload.objectUrl });
        return;
      }
      // Channels are a set. Tickets must stay in attestation order.
      const { channels, ...expected } = payload;
      const { channels: disclosed, ...actual } = decoded;
      expect(new Set(disclosed)).toEqual(new Set(channels));
      expect(actual).toEqual(expected);
    });

    it("rejects disclosures or a record kind on a deletion hint", () => {
      for (const hint of [
        { objectUrl, channels: ["private"] },
        { objectUrl, allowed: [] },
        { objectUrl, kind: "object" as const },
      ]) {
        // @ts-expect-error A deletion hint contains only the object URL.
        expect(() => inbox.encode(method, hint)).toThrow();
      }
    });

    it("requires a nonnegative safe integer size on storage references", () => {
      for (const size of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() =>
          inbox.encode(method, {
            objectUrl,
            storageReference: { ...storageReference, size },
          }),
        ).toThrow();
      }
      const missingSize = { objectUrl, storageReference: { key: "key" } };
      // @ts-expect-error Storage references require the size at compile time and at runtime.
      expect(() => inbox.encode(method, missingSize)).toThrow();
    });

    it("requires both a ticket and an index for a single recipient", () => {
      for (const allowed of [
        { actor: "reader", ticket },
        { actor: "reader", index: 1 },
      ]) {
        const incomplete = { objectUrl, storageReference, allowed };
        // @ts-expect-error Incomplete recipient entries must also fail at runtime.
        expect(() => inbox.encode(method, incomplete)).toThrow();
      }
    });

    it("rejects empty, truncated and unsupported encodings", () => {
      const payload = { objectUrl, storageReference };
      expect(() => inbox.encode("unknown-method", payload)).toThrow();
      expect(() => inbox.decode(new Uint8Array())).toThrow();
      const bytes = inbox.encode(method, payload);
      expect(() => inbox.decode(bytes.subarray(0, 1))).toThrow();
    });
  });
};
