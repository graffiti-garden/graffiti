import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { encode } from "@ipld/dag-cbor";
import { expect, test } from "vitest";
import { MAX_STORAGE_OVERHEAD } from "../../index.js";
import { prefixDagCborV1 } from "../dag-cbor.js";
import { storageRecordEncoderTests } from "../../tests/index.js";
import { StorageRecordEncoder } from "./index.js";

const method = "dag-cbor-v1";
storageRecordEncoderTests(() => new StorageRecordEncoder(), method);

test.each([
  ["object", "01a3616341026172006176a0"],
  ["media", "01a3616341026172016176a0"],
] as const)("encodes the v1 %s storage record bytes", async (kind, hex) => {
  const records = new StorageRecordEncoder();
  const bytes = await records.encode(method, {
    kind,
    channelAttestation: Uint8Array.of(2),
    value: {},
  });
  expect(Buffer.from(bytes).toString("hex")).toBe(hex);
  expect(() => records.decode(bytes.subarray(1))).toThrow();
  bytes[0] = 0xff;
  expect(() => records.decode(bytes)).toThrow();
});

test("rejects unknown record kinds", () => {
  const bytes = prefixDagCborV1(encode({ r: 2, c: Uint8Array.of(2), v: {} }));
  expect(() => new StorageRecordEncoder().decode(bytes)).toThrow();
});

test("rejects excessive metadata even when the bucket value is empty", () => {
  const bytes = prefixDagCborV1(
    encode({
      c: new Uint8Array(MAX_STORAGE_OVERHEAD),
      v: {},
    }),
  );
  expect(() => new StorageRecordEncoder().decode(bytes)).toThrow(GraffitiErrorTooLarge);
});

test("limits the combined metadata independently of the binary value", async () => {
  const storage = new StorageRecordEncoder();
  const value = { file: new Blob([new Uint8Array(64 * 1024)]) };
  const valueBytes = (await graffitiToCBOR(value)).byteLength;
  const encode = (length: number) =>
    storage.encode(method, {
      value,
      kind: "object",
      channelAttestation: new Uint8Array(length),
      allowedAttestations: [new Uint8Array(1024)],
    });

  // Measure the framing using the public encoder, then fill the remaining space.
  const sample = await encode(1024);
  const remaining = MAX_STORAGE_OVERHEAD - (sample.byteLength - valueBytes);
  const exact = await encode(1024 + remaining);
  expect(exact.byteLength).toBe(valueBytes + MAX_STORAGE_OVERHEAD);
  expect(storage.decode(exact).value).toEqual(value);
  await expect(encode(1024 + remaining + 1)).rejects.toThrow(GraffitiErrorTooLarge);
});
