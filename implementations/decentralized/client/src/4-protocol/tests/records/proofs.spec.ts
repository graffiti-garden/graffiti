import { afterEach, assert, beforeEach, describe, expect, test, vi } from "vitest";

import type { InboxPayload, RecordKind } from "../../../3-encodings/index.js";
import { Protocol } from "../../index.js";
import { InvalidAnnouncement } from "../../src/announcements/index.js";
import type { PreparedPost } from "../../src/storage-records.js";
import { randomBytes } from "@noble/hashes/utils.js";
import { encodingMethods, primitiveMethods } from "../../src/methods.js";
import {
  ContentAddresses,
  AllowedAttestations,
} from "../../../2-primitives/src/index.js";
import { maskGraffitiObject } from "@graffiti-garden/api/utilities";

describe("record preparation and announcement verification", async () => {
  const protocol = new Protocol();
  const {
    stringEncoder: strings,
    objectUrlEncoder: objectUrls,
    storageRecordEncoder: storageRecords,
    inboxPayloadEncoder: inboxPayloads,
  } = protocol;

  const value = {
    message: "Hello world!",
    nested: {
      foo: {
        bar: 42,
      },
    },
    array: [1, "something 👻", { key: "value" }],
    bytes: new Blob([Uint8Array.of(0, 255)]),
  };
  const channels = ["channel1👻", "channel2"];
  const allowed = ["did:web:noone.example.com", "did:web:someone.else.com"];
  const actor = "did:web:someone.example.com";
  const bucketEndpoint = "https://example.test/bucket";

  beforeEach(() => {
    vi.spyOn(protocol.dids, "resolve").mockResolvedValue({
      id: actor,
      service: [
        {
          id: "#graffitiStorageBucket",
          type: "GraffitiStorageBucket",
          serviceEndpoint: bucketEndpoint,
        },
      ],
    });
    vi.spyOn(protocol.buckets, "get");
  });
  afterEach(() => vi.restoreAllMocks());

  const prepared = await protocol.prepareForStorage<{}>(
    {
      value,
      channels,
      allowed,
    },
    actor,
  );
  const { allowedTickets, objectBytes, object } = prepared;
  assert(Array.isArray(allowedTickets));

  function referenceFor(
    { object, objectBytes, allowedTickets }: PreparedPost,
    kind?: RecordKind,
  ): Required<InboxPayload> {
    return {
      objectUrl: object.url,
      record: {
        storageBucketKey: "key",
        size: objectBytes.byteLength,
        channels: object.channels,
        allowed: object.allowed?.map((actor, i) => ({
          actor,
          ticket: allowedTickets![i],
        })),
        kind,
      },
    };
  }
  const reference = referenceFor(prepared);
  const { record } = reference;
  function verify(
    ref: Required<InboxPayload>,
    bytes = objectBytes,
    recipient: string | null = null,
  ) {
    vi.mocked(protocol.buckets.get).mockResolvedValueOnce(bytes);
    return protocol.verifyAnnouncement(
      { ...ref, ...objectUrls.decode(ref.objectUrl) },
      recipient,
    );
  }

  test("the author needs all channel names while a recipient can use one ticket", async () => {
    expect((await verify(reference, objectBytes, actor)).object).toEqual(object);
    const partial = { ...reference, record: { ...record, channels: [channels[0]] } };
    await expect(verify(partial, objectBytes, actor)).rejects.toBeInstanceOf(
      InvalidAnnouncement,
    );

    for (const [index, recipient] of allowed.entries()) {
      const visible = maskGraffitiObject(object, [], recipient);
      const result = await verify(
        {
          ...reference,
          record: {
            ...record,
            channels: visible.channels,
            allowed: { actor: recipient, ticket: allowedTickets[index], index },
          },
        },
        objectBytes,
        recipient,
      );
      expect(result.object).toEqual(visible);
    }
  });

  test("stores and passes through the primitive's attestation bytes unchanged", async () => {
    const attestation = Uint8Array.of(0xff, 42);
    const match = vi.fn(
      async (_attestation: Uint8Array, _actor: string, candidates: string[]) => ({
        channels: candidates,
        complete: true,
      }),
    );
    vi.spyOn(protocol.channelAttestations, "attest").mockResolvedValue(attestation);
    vi.spyOn(protocol.channelAttestations, "match").mockImplementation(match);
    const encoded = await protocol.prepareForStorage<{}>(
      { value: {}, channels },
      actor,
    );
    expect(storageRecords.decode(encoded.objectBytes).channelAttestation).toEqual(
      attestation,
    );
    const verified = await verify(referenceFor(encoded), encoded.objectBytes);
    expect(verified.channelAttestation).toEqual(attestation);
    expect(match).toHaveBeenCalledWith(attestation, actor, channels);
  });

  test("binds the announced record kind to the stored kind", async () => {
    const encoded = await protocol.prepareForStorage<{}>(
      { value: {}, channels: [] },
      actor,
      "media",
    );
    expect(storageRecords.decode(encoded.objectBytes).kind).toBe("media");
    await expect(
      verify(referenceFor(encoded, "media"), encoded.objectBytes),
    ).resolves.toMatchObject({ object: encoded.object });
    for (const kind of [undefined, "object"] as const) {
      await expect(
        verify(referenceFor(encoded, kind), encoded.objectBytes),
      ).rejects.toMatchObject({
        cause: { message: "Record kind does not match storage value" },
      });
    }
  });

  test("reads the announced key from the author's bucket and restores the value", async () => {
    expect((await verify(reference)).object.value).toEqual(value);
    expect(protocol.dids.resolve).toHaveBeenCalledWith(actor);
    expect(protocol.buckets.get).toHaveBeenCalledWith(
      bucketEndpoint,
      record.storageBucketKey,
      expect.objectContaining({ maxBytes: record.size }),
    );
  });

  test("checks the record, claimed channels, and recipient independently", async () => {
    const firstRecipient = allowed[0];
    const visible = maskGraffitiObject(object, channels, firstRecipient);
    const entry = { actor: firstRecipient, ticket: allowedTickets[0], index: 0 };
    const claim = { ...record, channels: visible.channels, allowed: entry };
    const verifyClaim = (
      record: typeof claim,
      bytes = objectBytes,
      recipient = firstRecipient,
    ) => verify({ ...reference, record }, bytes, recipient);

    expect((await verifyClaim(claim)).object.value).toEqual(visible.value);
    const partial = { ...claim, channels: [channels[1]] };
    expect((await verifyClaim(partial)).object.channels).toEqual(partial.channels);

    const alteredBytes = objectBytes.slice();
    alteredBytes[alteredBytes.length - 1] ^= 1;
    await expect(verifyClaim(claim, alteredBytes)).rejects.toMatchObject({
      cause: { message: "Content address is invalid" },
    });
    await expect(
      verifyClaim({ ...claim, channels: ["wrong", ...channels.slice(1)] }),
    ).rejects.toMatchObject({
      cause: { message: "Claimed channels do not match the attestation" },
    });
    await expect(verify({ ...reference, record: claim })).rejects.toBeInstanceOf(
      InvalidAnnouncement,
    );
    await expect(
      verifyClaim(claim, objectBytes, "did:example:other"),
    ).rejects.toBeInstanceOf(InvalidAnnouncement);
    for (const allowed of [
      { ...entry, ticket: allowedTickets[1] },
      { ...entry, index: 1 },
    ]) {
      await expect(verifyClaim({ ...claim, allowed })).rejects.toMatchObject({
        cause: { message: "Invalid allowed attestation for recipient" },
      });
    }

    const next = await protocol.prepareForStorage(
      { value: { text: "new value" }, channels },
      actor,
    );
    expect(await verify(referenceFor(next), next.objectBytes)).toMatchObject({
      object: next.object,
    });
  });

  test("incorrect content address", async () => {
    const url = objectUrls.encode(
      actor,
      await strings.encode(encodingMethods.string, randomBytes()),
    );

    await expect(verify({ ...reference, objectUrl: url })).rejects.toBeInstanceOf(
      InvalidAnnouncement,
    );
  });

  test("incorrect bytes", async () => {
    const wrongObjectBytes = randomBytes();
    const correctContentAddress = objectUrls.decode(object.url).contentAddress;
    const correctContentAddressBytes = await strings.decode(correctContentAddress);
    const contentAddresses = new ContentAddresses();
    const contentAddressMethod = await contentAddresses.getMethod(
      correctContentAddressBytes,
    );
    const wrongContentAddressBytes = await contentAddresses.register(
      contentAddressMethod,
      wrongObjectBytes,
    );
    const wrongContentAddress = await strings.encode(
      encodingMethods.string,
      wrongContentAddressBytes,
    );
    const wrongObjectUrl = objectUrls.encode(actor, wrongContentAddress);

    await expect(
      verify(
        {
          objectUrl: wrongObjectUrl,
          record: { ...record, size: wrongObjectBytes.byteLength },
        },
        wrongObjectBytes,
      ),
    ).rejects.toBeInstanceOf(InvalidAnnouncement);
  });

  test("incorrect format", async () => {
    // These bytes have a valid encoding and address, but do not describe a storage record.
    const wrongObjectBytes = inboxPayloads.encode(encodingMethods.inboxPayload, {
      objectUrl: object.url,
      record: { storageBucketKey: "key", size: objectBytes.byteLength },
    });
    const correctContentAddress = objectUrls.decode(object.url).contentAddress;
    const correctContentAddressBytes = await strings.decode(correctContentAddress);
    const contentAddresses = new ContentAddresses();
    const contentAddressMethod = await contentAddresses.getMethod(
      correctContentAddressBytes,
    );
    const wrongContentAddressBytes = await contentAddresses.register(
      contentAddressMethod,
      wrongObjectBytes,
    );
    const wrongContentAddress = await strings.encode(
      encodingMethods.string,
      wrongContentAddressBytes,
    );
    const wrongObjectUrl = objectUrls.encode(actor, wrongContentAddress);
    await expect(
      verify(
        {
          objectUrl: wrongObjectUrl,
          record: { ...record, size: wrongObjectBytes.byteLength },
        },
        wrongObjectBytes,
      ),
    ).rejects.toBeInstanceOf(InvalidAnnouncement);
  });

  test("missing allowed tickets", async () => {
    await expect(
      verify({ ...reference, record: { ...record, allowed: undefined } }),
    ).rejects.toBeInstanceOf(InvalidAnnouncement);
  });

  test("an author's list must account for every stored attestation", async () => {
    const partial = [{ actor: allowed[0], ticket: allowedTickets[0] }];
    await expect(
      verify({ ...reference, record: { ...record, allowed: partial } }),
    ).rejects.toMatchObject({
      cause: { message: "Recipient count does not match stored attestations" },
    });
  });

  test("wrong allowed tickets", async () => {
    const wrongAllowedTickets = await Promise.all(
      allowedTickets.map(
        async () =>
          (
            await new AllowedAttestations().attest(
              primitiveMethods.allowedAttestation,
              "did:web:not-the-right.actor",
            )
          ).ticket,
      ),
    );

    const entries = allowed.map((actor, i) => ({
      actor,
      ticket: wrongAllowedTickets[i],
    }));
    await expect(
      verify({ ...reference, record: { ...record, allowed: entries } }),
    ).rejects.toBeInstanceOf(InvalidAnnouncement);
  });

  test("wrong recipients", async () => {
    const entries = allowed.map((actor, i) => ({
      actor: `${actor}-wrong`,
      ticket: allowedTickets[i],
    }));
    await expect(
      verify({ ...reference, record: { ...record, allowed: entries } }),
    ).rejects.toBeInstanceOf(InvalidAnnouncement);
  });

  test("estimating a draft does not read its binary data", async () => {
    const blob = new Blob([new Uint8Array(1024 * 1024)]);
    const read = vi.spyOn(blob, "arrayBuffer");
    const size = await protocol.sizeOf({ value: { blob }, channels }, { actor });
    expect(size).toBeGreaterThan(blob.size);
    expect(size).toBeLessThan(Infinity);
    expect(read).not.toHaveBeenCalled();
  });

  test.each([actor, "did:example:🪴/!?~", `did:example:${"%2F".repeat(64)}`])(
    "predicts the posted size for %s",
    async (actor) => {
      const draft = { value, channels: [...channels, channels[0]], allowed };
      const predicted = await protocol.sizeOf(draft, { actor });
      const prepared = await protocol.prepareForStorage(draft, actor, "object");
      expect(predicted).toBe(await protocol.sizeOf(prepared.object));
    },
  );
});
