import { assert, describe, expect, test } from "vitest";

import {
  encodeObjectUrl,
  decodeObjectUrl,
  ObjectEncoding,
  RECORD_KIND_OBJECT,
  RECORD_KIND_MEDIA,
  stripGraffitiUrlAddendums,
} from "./3-object-encoding.js";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  STRING_ENCODER_METHOD_BASE64URL,
  StringEncoder,
} from "../2-primitives/1-string-encoding.js";
import { ContentAddresses } from "../2-primitives/2-content-addresses.js";
import { ChannelAttestations } from "../2-primitives/3-channel-attestations.js";
import {
  ALLOWED_ATTESTATION_METHOD_HMAC_SHA256,
  AllowedAttestations,
} from "../2-primitives/4-allowed-attestations.js";
import {
  encode as dagCborEncode,
  decode as dagCborDecode,
} from "@ipld/dag-cbor";
import { maskGraffitiObject } from "@graffiti-garden/api/utilities";

export function objectEncodingTests() {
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
    const objectEncoding = new ObjectEncoding({
      stringEncoder: new StringEncoder(),
      allowedAttestations: new AllowedAttestations(),
      channelAttestations: new ChannelAttestations(),
      contentAddresses: new ContentAddresses(),
    });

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

    const { allowedTickets, tags, objectBytes, object } =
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
      await objectEncoding.validate(object, tags, objectBytes, {
        allowedTickets,
      });

      for (const [index, recipient] of allowed.entries()) {
        const masked = maskGraffitiObject(object, [], recipient);
        await objectEncoding.validate(masked, tags, objectBytes, {
          recipient: recipient,
          allowedTicket: allowedTickets[index],
          allowedIndex: index,
        });
      }
    });

    test("binds the announced record kind to the stored kind", async () => {
      const encoded = await objectEncoding.encode<{}>({ value: {}, channels: [] }, actor, RECORD_KIND_MEDIA);
      const stored = dagCborDecode(encoded.objectBytes);
      expect(stored).toHaveProperty("r", 1);
      expect(stored).not.toHaveProperty("kind");
      await expect(objectEncoding.validate(encoded.object, encoded.tags, encoded.objectBytes, undefined, RECORD_KIND_MEDIA))
        .resolves.toBeUndefined();
      for (const kind of [undefined, RECORD_KIND_OBJECT] as const) {
        await expect(objectEncoding.validate(encoded.object, encoded.tags, encoded.objectBytes, undefined, kind))
          .rejects.toThrow("Record kind does not match storage value");
      }
    });

    test("incorrect value", async () => {
      await expect(
        objectEncoding.validate(
          {
            ...object,
            value: {
              ...object.value,
              extra: "field",
            },
          },
          tags,
          objectBytes,
          {
            allowedTickets,
          },
        ),
      ).rejects.toThrow();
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
        objectEncoding.validate(
          {
            ...object,
            url,
          },
          [new TextEncoder().encode(url), ...tags.slice(1)],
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
        objectEncoding.validate(
          {
            ...object,
            url: wrongObjectUrl,
          },
          [new TextEncoder().encode(wrongObjectUrl), ...tags.slice(1)],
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
        objectEncoding.validate(
          {
            ...object,
            url: wrongObjectUrl,
          },
          [new TextEncoder().encode(wrongObjectUrl), ...tags.slice(1)],
          wrongObjectBytes,
          {
            allowedTickets,
          },
        ),
      ).rejects.toThrow();
    });

    test("missing allowed tickets", async () => {
      await expect(
        objectEncoding.validate(object, tags, objectBytes),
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
        objectEncoding.validate(object, tags, objectBytes, {
          allowedTickets: wrongAllowedTickets,
        }),
      ).rejects.toThrow();
    });

    test("wrong recipients", async () => {
      const wrongRecipients = allowed.map((recipient) => recipient + "-wrong");

      await expect(
        objectEncoding.validate(
          {
            ...object,
            allowed: wrongRecipients,
          },
          tags,
          objectBytes,
          {
            allowedTickets,
          },
        ),
      ).rejects.toThrow();
    });

    test("predicts the posted size before the content address exists", async () => {
      const draft = { value, channels: [...channels, channels[0]], allowed };
      const predicted = await objectEncoding.objectSize(draft, { actor });
      expect(predicted).toBe(await objectEncoding.objectSize(object));
    });
  });
}
