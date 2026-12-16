import { decode, encode } from "@ipld/dag-cbor";
import { expect, test } from "vitest";
import { inboxPayloadEncoderTests } from "../../tests/index.js";
import { InboxPayloadEncoder } from "./index.js";

const method = "dag-cbor-v1";
inboxPayloadEncoderTests(() => new InboxPayloadEncoder(), method);

const inboxPayloads = new InboxPayloadEncoder();

test("round-trips a zero size even though a framed record needs at least one byte", () => {
  const payload = { objectUrl: "url", record: { storageBucketKey: "key", size: 0 } };
  expect(inboxPayloads.decode(inboxPayloads.encode(method, payload))).toEqual(payload);
});

test("encodes a deletion as just the URL", () => {
  expect(inboxPayloads.encode(method, { objectUrl: "u" })).toEqual(
    Uint8Array.of(1, ...encode({ u: "u" })),
  );
});

test("packs a live reference, including the recipient proof, into short fields", () => {
  const ticket = Uint8Array.of(255);
  const bytes = inboxPayloads.encode(method, {
    objectUrl: "url",
    record: {
      storageBucketKey: "key",
      size: 9,
      channels: ["a"],
      kind: "object",
      allowed: { actor: "reader", ticket, index: 0 },
    },
  });
  expect(decode(bytes.subarray(1))).toEqual({
    u: "url",
    k: "key",
    s: 9,
    c: ["a"],
    a: ["reader"],
    r: 0,
    p: { t: ticket, i: 0 },
  });
});

test("packs the author's actors and tickets without repeating field names", () => {
  const tickets = [Uint8Array.of(12), Uint8Array.of(34)];
  const bytes = inboxPayloads.encode(method, {
    objectUrl: "url",
    record: {
      storageBucketKey: "key",
      size: 9,
      allowed: [
        { actor: "bob", ticket: tickets[0] },
        { actor: "carol", ticket: tickets[1] },
      ],
    },
  });
  expect(decode(bytes.subarray(1))).toEqual({
    u: "url",
    k: "key",
    s: 9,
    a: ["bob", "carol"],
    p: tickets,
  });
});

test("keeps the media code on the wire and rejects unknown format bytes", () => {
  const payload = {
    objectUrl: "url",
    record: { storageBucketKey: "key", size: 9, kind: "media" },
  } as const;
  const bytes = inboxPayloads.encode(method, payload);
  expect(decode(bytes.subarray(1))).toMatchObject({ r: 1 });
  expect(inboxPayloads.decode(bytes)).toEqual(payload);
  expect(() => inboxPayloads.decode(bytes.with(0, 0xff))).toThrow();
});

test.each([
  { u: "url", k: "key", s: 0, r: 2 },
  { u: "url", k: "key" },
  { u: "url", s: 0 },
  { u: "url", c: ["channel"] },
  { u: "url", k: "key", s: -1 },
  { u: "url", k: "key", s: 1, p: { t: Uint8Array.of(0) } },
  { u: "url", k: "key", s: 1, a: ["bob"] },
  { u: "url", k: "key", s: 1, p: [] },
  { u: "url", k: "key", s: 1, a: null, p: [] },
  { u: "url", k: "key", s: 1, a: ["bob"], p: [] },
  { u: "url", k: "key", s: 1, a: ["bob", "carol"], p: { t: Uint8Array.of(0), i: 1 } },
])("rejects incomplete or inconsistent records", (record) => {
  expect(() => inboxPayloads.decode(Uint8Array.of(1, ...encode(record)))).toThrow();
});
