import { assert, describe, expect, test, vi } from "vitest";

import {
  encodeObjectUrl,
  decodeObjectUrl,
  ObjectEncoding,
  RECORD_KIND_OBJECT,
  RECORD_KIND_MEDIA,
  stripGraffitiUrlAddendums,
} from "../src/object-encoding.js";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  StringEncoder, STRING_ENCODER_METHOD_BASE64URL,
  ContentAddresses, ChannelAttestations,
  AllowedAttestations, ALLOWED_ATTESTATION_METHOD_HMAC_SHA256,
} from "../../2-primitives/src/index.js";
import {
  encode as dagCborEncode,
  decode as dagCborDecode,
} from "@ipld/dag-cbor";
import { maskGraffitiObject } from "@graffiti-garden/api/utilities";

describe("object Urls", () => {
  test("literal ? and # layers do not change the canonical Graffiti URL", () => {
    const canonical = encodeObjectUrl("did:web:example.com/path?encoded", "content#encoded");
    expect(stripGraffitiUrlAddendums(`${canonical}?first.layer=x%3Fy#second.layer=z`)).toBe(canonical);
    expect(stripGraffitiUrlAddendums(`${canonical}#first.layer=x%23y?second.layer=z`)).toBe(canonical);
    expect(decodeObjectUrl(canonical).actor).toBe("did:web:example.com/path?encoded");
    expect(decodeObjectUrl(canonical).contentAddress).toBe("content#encoded");
    expect(stripGraffitiUrlAddendums("https://example.com/file?size=large")).toBe(
      "https://example.com/file?size=large",
    );
    expect(stripGraffitiUrlAddendums("https://example.com/file#preview")).toBe(
      "https://example.com/file#preview",
    );
  });

  for (const actor of [
    "did:plc:alsdkjfkdjf",
    "did:web:example.com/someone",
    "did:example:123456789abcdefghi👻",
  ]) {
    test(`encodeObjectUrl encodes and decodes correctly with actor: ${actor}`, async () => {
      const contentAddressBytes = randomBytes();
      const contentAddress = await new StringEncoder().encode(
        STRING_ENCODER_METHOD_BASE64URL,
        contentAddressBytes,
      );

      const url = encodeObjectUrl(actor, contentAddress);
      const decoded = decodeObjectUrl(url);
      expect(decoded.actor).toBe(actor);
      expect(decoded.contentAddress).toBe(contentAddress);
    });
  }

  for (const invalidUrl of [
    "http://example.com/not-an-object-url",
    "graffiti:",
    "graffiti:",
    "graffiti:no-content-address",
    "graffiti:too:many:parts",
  ]) {
    test(`Invalid Graffiti URL: ${invalidUrl}`, () => {
      expect(() => decodeObjectUrl(invalidUrl)).toThrow();
    });
  }
});

describe("object encoding and validation", async () => {
  const primitives = {
    stringEncoder: new StringEncoder(),
    allowedAttestations: new AllowedAttestations(),
    channelAttestations: new ChannelAttestations(),
    contentAddresses: new ContentAddresses(),
  };
  const objectEncoding = new ObjectEncoding(primitives);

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

  const { allowedTickets, objectBytes, object } =
    await objectEncoding.encode<{}>(
      {
        value,
        channels,
        allowed,
      },
      actor,
    );
  assert(Array.isArray(allowedTickets));

  test("validate private", async () => {
    await objectEncoding.decode(object, objectBytes, {
      allowedTickets,
    });

    for (const [index, recipient] of allowed.entries()) {
      const masked = maskGraffitiObject(object, [], recipient);
      await objectEncoding.decode(masked, objectBytes, {
        recipient: recipient,
        allowedTicket: allowedTickets[index],
        allowedIndex: index,
      });
    }
  });

  test("stores and passes through the primitive's mask bytes unchanged", async () => {
    const mask = Uint8Array.of(0xff, 42);
    const match = vi.fn(async (_mask: Uint8Array, _actor: string, candidates: string[]) => candidates);
    const encoding = new ObjectEncoding({ ...primitives, channelAttestations: { attest: async () => mask, match } });
    const record = await encoding.encode({ value: {}, channels }, actor);
    const stored = dagCborDecode(record.objectBytes);
    expect(stored).toHaveProperty("c", mask);
    expect(stored).not.toHaveProperty("n");
    expect((await encoding.decode(record.object, record.objectBytes)).channelMask).toEqual(mask);
    expect(match).toHaveBeenCalledWith(mask, actor, channels);
  });

  test("binds the announced record kind to the stored kind", async () => {
    const encoded = await objectEncoding.encode<{}>({ value: {}, channels: [] }, actor, RECORD_KIND_MEDIA);
    const stored = dagCborDecode(encoded.objectBytes);
    expect(stored).toHaveProperty("r", 1);
    expect(stored).not.toHaveProperty("kind");
    await expect(objectEncoding.decode(encoded.object, encoded.objectBytes, undefined, RECORD_KIND_MEDIA))
      .resolves.toMatchObject({ object: encoded.object });
    for (const kind of [undefined, RECORD_KIND_OBJECT] as const) {
      await expect(objectEncoding.decode(encoded.object, encoded.objectBytes, undefined, kind))
        .rejects.toThrow("Record kind does not match storage value");
    }
  });

  test("restores the value from verified storage bytes", async () => {
    const { value, ...reference } = object;
    expect((await objectEncoding.decode(reference, objectBytes, { allowedTickets })).object.value).toEqual(value);
  });

  test("checks the record, claimed channels, and recipient independently", async () => {
    const recipient = allowed[0];
    const { value: expectedValue, ...header } = maskGraffitiObject(object, channels, recipient);
    const proof = { recipient, allowedTicket: allowedTickets[0], allowedIndex: 0 };
    const decode = (reference = header, bytes = objectBytes, recipientProof = proof) =>
      objectEncoding.decode(reference, bytes, recipientProof);

    expect((await decode()).object.value).toEqual(expectedValue);
    const partial = { ...header, channels: [channels[1]] };
    expect((await decode(partial)).object.channels).toEqual(partial.channels);

    const alteredBytes = objectBytes.slice();
    alteredBytes[alteredBytes.length - 1] ^= 1;
    await expect(decode(header, alteredBytes)).rejects.toThrow("Content address is invalid");
    await expect(decode({ ...header, channels: ["wrong", ...channels.slice(1)] }))
      .rejects.toThrow("Claimed channels do not match the mask");
    await expect(decode(header, objectBytes, { ...proof, recipient: "did:example:other" }))
      .rejects.toThrow();

    await expect(decode(header, objectBytes, { ...proof, allowedTicket: allowedTickets[1] }))
      .rejects.toThrow("Invalid allowed attestation for recipient");

    const next = await objectEncoding.encode({ value: { text: "new value" }, channels }, actor);
    expect(await objectEncoding.decode(next.object, next.objectBytes)).toMatchObject({ object: next.object });
  });

  test("incorrect content address", async () => {
    const url = encodeObjectUrl(
      actor,
      await new StringEncoder().encode(
        STRING_ENCODER_METHOD_BASE64URL,
        randomBytes(),
      ),
    );

    await expect(
      objectEncoding.decode(
        {
          ...object,
          url,
        },
        objectBytes,
        {
          allowedTickets,
        },
      ),
    ).rejects.toThrow();
  });

  test("incorrect bytes", async () => {
    const wrongObjectBytes = randomBytes();
    const correctContentAddress = decodeObjectUrl(object.url).contentAddress;
    const correctContentAddressBytes = await new StringEncoder().decode(
      correctContentAddress,
    );
    const contentAddresses = new ContentAddresses();
    const contentAddressMethod = await contentAddresses.getMethod(
      correctContentAddressBytes,
    );
    const wrongContentAddressBytes = await contentAddresses.register(
      contentAddressMethod,
      wrongObjectBytes,
    );
    const wrongContentAddress = await new StringEncoder().encode(
      STRING_ENCODER_METHOD_BASE64URL,
      wrongContentAddressBytes,
    );
    const wrongObjectUrl = encodeObjectUrl(actor, wrongContentAddress);

    await expect(
      objectEncoding.decode(
        {
          ...object,
          url: wrongObjectUrl,
        },
        wrongObjectBytes,
        {
          allowedTickets,
        },
      ),
    ).rejects.toThrow();
  });

  test("incorrect format", async () => {
    const wrongData = {
      not: "the expected format",
    };
    const wrongObjectBytes = dagCborEncode(wrongData);
    const correctContentAddress = decodeObjectUrl(object.url).contentAddress;
    const correctContentAddressBytes = await new StringEncoder().decode(
      correctContentAddress,
    );
    const contentAddresses = new ContentAddresses();
    const contentAddressMethod = await contentAddresses.getMethod(
      correctContentAddressBytes,
    );
    const wrongContentAddressBytes = await contentAddresses.register(
      contentAddressMethod,
      wrongObjectBytes,
    );
    const wrongContentAddress = await new StringEncoder().encode(
      STRING_ENCODER_METHOD_BASE64URL,
      wrongContentAddressBytes,
    );
    const wrongObjectUrl = encodeObjectUrl(actor, wrongContentAddress);
    await expect(
      objectEncoding.decode(
        {
          ...object,
          url: wrongObjectUrl,
        },
        wrongObjectBytes,
        {
          allowedTickets,
        },
      ),
    ).rejects.toThrow();
  });

  test("missing allowed tickets", async () => {
    await expect(
      objectEncoding.decode(object, objectBytes),
    ).rejects.toThrow();
  });

  test("wrong allowed tickets", async () => {
    const wrongAllowedTickets = await Promise.all(
      allowedTickets.map(
        async (ticket) =>
          (
            await new AllowedAttestations().attest(
              ALLOWED_ATTESTATION_METHOD_HMAC_SHA256,
              "did:web:not-the-right.actor",
            )
          ).ticket,
      ),
    );

    await expect(
      objectEncoding.decode(object, objectBytes, {
        allowedTickets: wrongAllowedTickets,
      }),
    ).rejects.toThrow();
  });

  test("wrong recipients", async () => {
    const wrongRecipients = allowed.map((recipient) => recipient + "-wrong");

    await expect(
      objectEncoding.decode(
        {
          ...object,
          allowed: wrongRecipients,
        },
        objectBytes,
        {
          allowedTickets,
        },
      ),
    ).rejects.toThrow();
  });

  test("predicts the posted size before the content address exists", async () => {
    const draft = { value, channels: [...channels, channels[0]], allowed };
    const predicted = await objectEncoding.sizeOf(draft, { actor });
    expect(predicted).toBe(await objectEncoding.sizeOf(object));
  });
});
