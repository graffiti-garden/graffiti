import { Resolver, type DIDResolutionResult } from "did-resolver";
import { decentralizedIdentifiersTests } from "../../../../tests/index.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { DecentralizedIdentifiers } from "../index.js";

describe("did:web and did:plc", () => {
  const identifiers = [
    "did:web:identity.foundation",
    "did:plc:44ybard66vv44zksje25o7dz",
  ];

  beforeAll(() => {
    vi.spyOn(Resolver.prototype, "resolve").mockImplementation(async (did) => ({
      didDocument: identifiers.includes(did) ? { id: did } : null,
      didDocumentMetadata: {},
      didResolutionMetadata: {},
    }));
  });
  afterAll(() => vi.restoreAllMocks());

  decentralizedIdentifiersTests(
    () => new DecentralizedIdentifiers(),
    identifiers,
    ["did:invalid:12345", "did:web:missing.example"],
  );
});

describe("DecentralizedIdentifiers", () => {
  const did = "did:web:example.com";
  const other = "did:web:other.test";
  const found: DIDResolutionResult = {
    didDocument: { id: did },
    didDocumentMetadata: {},
    didResolutionMetadata: {},
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test.each([
    { problem: "a missing document", didDocument: null, didResolutionMetadata: {} },
    {
      problem: "a mismatched ID",
      didDocument: { id: other },
      didResolutionMetadata: {},
    },
    {
      problem: "a validation error",
      didDocument: { id: did },
      didResolutionMetadata: { error: "notFound" },
    },
  ])(
    "retries $problem after one second",
    async ({ didDocument, didResolutionMetadata }) => {
      const lookup = vi
        .spyOn(Resolver.prototype, "resolve")
        .mockResolvedValueOnce({
          didDocument,
          didResolutionMetadata,
          didDocumentMetadata: {},
        })
        .mockResolvedValue(found);
      const dids = new DecentralizedIdentifiers();

      await expect(dids.resolve(did)).rejects.toThrow();
      vi.advanceTimersByTime(999);
      await expect(dids.resolve(did)).rejects.toThrow();
      expect(lookup).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(1);
      await expect(dids.resolve(did)).resolves.toEqual(found.didDocument);
      expect(lookup).toHaveBeenCalledTimes(2);
    },
  );

  test("shares an outstanding lookup and starts the failure timeout when it settles", async () => {
    const request = Promise.withResolvers<DIDResolutionResult>();
    const lookup = vi
      .spyOn(Resolver.prototype, "resolve")
      .mockReturnValueOnce(request.promise)
      .mockImplementation(async (id) => ({ ...found, didDocument: { id } }));
    const dids = new DecentralizedIdentifiers();

    const first = dids.resolve(did);
    vi.advanceTimersByTime(5_000);
    const second = dids.resolve(did);
    expect(lookup).toHaveBeenCalledOnce();
    const offline = new TypeError("Offline");
    request.reject(offline);
    await expect(first).rejects.toBe(offline);
    await expect(second).rejects.toBe(offline);

    vi.advanceTimersByTime(999);
    await expect(dids.resolve(did)).rejects.toBe(offline);
    await expect(dids.resolve(other)).resolves.toEqual({ id: other });
    expect(lookup).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1);
    await expect(Promise.all([dids.resolve(did), dids.resolve(did)])).resolves.toEqual([
      found.didDocument,
      found.didDocument,
    ]);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  test("releases expired documents even when we never see the author again", async () => {
    vi.spyOn(Resolver.prototype, "resolve").mockResolvedValue(found);
    const dids = new DecentralizedIdentifiers();
    await dids.resolve(did);
    vi.runAllTimers();
    expect(dids["resolutions"].size).toBe(0);
  });

  test("a failed refresh never falls back to the expired document", async () => {
    const replacement = {
      id: did,
      service: [{ id: "#bucket", type: "bucket", serviceEndpoint: "https://new.test" }],
    };
    const lookup = vi
      .spyOn(Resolver.prototype, "resolve")
      .mockResolvedValueOnce(found)
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValue({ ...found, didDocument: replacement });
    const dids = new DecentralizedIdentifiers();

    await expect(dids.resolve(did)).resolves.toEqual(found.didDocument);
    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    await expect(dids.resolve(did)).resolves.toEqual(found.didDocument);
    expect(lookup).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1);
    await expect(dids.resolve(did)).rejects.toThrow("Offline");
    await expect(dids.resolve(did)).rejects.toThrow("Offline");
    expect(lookup).toHaveBeenCalledTimes(2);

    // A background tab can resume after expiry with the cleanup timer still
    // pending. Its late callback must leave the new document alone.
    vi.setSystemTime(Date.now() + 1_000);
    await expect(dids.resolve(did)).resolves.toEqual(replacement);
    vi.advanceTimersByTime(1_000);
    await expect(dids.resolve(did)).resolves.toEqual(replacement);
    expect(lookup).toHaveBeenCalledTimes(3);
  });
});
