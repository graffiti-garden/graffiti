import { assert, beforeAll, describe, expect, it } from "vitest";
import type { StorageRecordEncoder } from "../index.js";

export const storageRecordEncoderTests = (
  useStorageRecordEncoder: () => StorageRecordEncoder,
  method: string,
) => {
  describe.concurrent(`Storage record (${method})`, () => {
    const channelAttestation = Uint8Array.of(2, 0, 3);
    let storage: StorageRecordEncoder;
    beforeAll(() => {
      storage = useStorageRecordEncoder();
    });

    it.each([undefined, "object", "media"] as const)(
      "round-trips record kind %s, values and attestations",
      async (kind) => {
        const data = new Uint8Array(64 * 1024);
        data.set([0, 255]);
        const allowedAttestations = [Uint8Array.of(1, 2)];
        const stored = await storage.encode(method, {
          kind,
          value: { files: [new Blob([data])] },
          channelAttestation,
          allowedAttestations,
        });

        const { value, ...metadata } = useStorageRecordEncoder().decode(stored);
        expect(metadata).toEqual({ kind, channelAttestation, allowedAttestations });
        assert("files" in value && Array.isArray(value.files));
        expect(value.files).toEqual([expect.any(Blob)]);
        expect(new Uint8Array(await value.files[0].arrayBuffer())).toEqual(data);
      },
    );

    it("round-trips a public record without recipient attestations", async () => {
      const record = { value: { text: "hello" }, channelAttestation };
      expect(storage.decode(await storage.encode(method, record))).toEqual(record);
    });

    it("rejects empty, truncated and unsupported encodings", async () => {
      const record = { value: {}, channelAttestation };
      await expect(storage.encode("unknown-method", record)).rejects.toThrow();
      expect(() => storage.decode(new Uint8Array())).toThrow();
      const bytes = await storage.encode(method, record);
      expect(() => storage.decode(bytes.subarray(0, 1))).toThrow();
    });
  });
};
