import type { DIDResolutionResult, Resolver } from "did-resolver";
import { describe, expect, test, vi } from "vitest";
import { DecentralizedIdentifiers } from "../index.js";

describe("DecentralizedIdentifiers", () => {
  test("coalesces simultaneous resolutions", async () => {
    const dids = new DecentralizedIdentifiers();
    const did = "did:web:example.com";
    const found: DIDResolutionResult = {
      didDocument: { id: did },
      didDocumentMetadata: {},
      didResolutionMetadata: {},
    };
    let finish!: (result: DIDResolutionResult) => void;
    const lookup = vi.fn<Resolver["resolve"]>().mockImplementation(
      () => new Promise((resolve) => { finish = resolve; }),
    );
    Object.defineProperty(dids, "resolver", { value: { resolve: lookup } });

    const first = dids.resolve(did);
    const second = dids.resolve(did);
    expect(lookup).toHaveBeenCalledTimes(1);

    finish(found);
    await expect(Promise.all([first, second])).resolves.toEqual([
      found.didDocument,
      found.didDocument,
    ]);

    lookup.mockResolvedValue(found);
    await expect(dids.resolve(did)).resolves.toEqual(found.didDocument);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  test("learns rotated endpoints after expiry and retries a failed refresh", async () => {
    const dids = new DecentralizedIdentifiers();
    const did = "did:web:example.com";
    const before: DIDResolutionResult = {
      didDocument: { id: did, service: [{ id: "#bucket", type: "bucket", serviceEndpoint: "https://old.test" }] },
      didDocumentMetadata: {}, didResolutionMetadata: {},
    };
    const after: DIDResolutionResult = {
      ...before,
      didDocument: { id: did, service: [{ id: "#bucket", type: "bucket", serviceEndpoint: "https://new.test" }] },
    };
    const lookup = vi.fn<Resolver["resolve"]>()
      .mockResolvedValueOnce(before)
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue(after);
    Object.defineProperty(dids, "resolver", { value: { resolve: lookup } });
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      await expect(dids.resolve(did)).resolves.toEqual(before.didDocument);
      // Ordinary reads reuse the cached endpoint throughout its lifetime.
      clock.mockReturnValue(60 * 60 * 1000 - 1);
      await expect(dids.resolve(did)).resolves.toEqual(before.didDocument);
      expect(lookup).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(60 * 60 * 1000);
      await expect(dids.resolve(did)).rejects.toThrow("Offline");
      // Expiry does not cache the failure or keep the old endpoint forever.
      await expect(dids.resolve(did)).resolves.toEqual(after.didDocument);
      expect(lookup).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  test("retries a failed resolution", async () => {
    const dids = new DecentralizedIdentifiers();
    const did = "did:web:example.com";
    const found: DIDResolutionResult = {
      didDocument: { id: did },
      didDocumentMetadata: {},
      didResolutionMetadata: {},
    };
    const lookup = vi.fn<Resolver["resolve"]>()
      .mockResolvedValueOnce({
        didDocument: null,
        didDocumentMetadata: {},
        didResolutionMetadata: { error: "notFound" },
      })
      .mockResolvedValueOnce(found);
    Object.defineProperty(dids, "resolver", { value: { resolve: lookup } });

    const failed = await Promise.allSettled([
      dids.resolve(did),
      dids.resolve(did),
    ]);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(failed.map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);

    await expect(dids.resolve(did)).resolves.toEqual(found.didDocument);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
