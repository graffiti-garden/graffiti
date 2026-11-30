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
import { ContentAddresses, CONTENT_ADDRESS_METHOD_SHA256 } from "../2-primitives/2-content-addresses.js";
import { matchChannels } from "../2-primitives/3-channel-attestations.js";
import {
  ALLOWED_ATTESTATION_METHOD_HMAC_SHA256,
  AllowedAttestations,
} from "../2-primitives/4-allowed-attestations.js";
import {
  encode as dagCborEncode,
  decode as dagCborDecode,
} from "@ipld/dag-cbor";
import {
  maskGraffitiObject,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";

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

    test("repeated memberships are salted, author-bound, and independent of inbox routing", async () => {
      const other = await objectEncoding.encode<{}>({ value, channels, allowed }, actor);
      const mask = await objectEncoding.validate(object, objectBytes, { allowedTickets });
      const otherMask = await objectEncoding.validate(other.object, other.objectBytes, { allowedTickets: other.allowedTickets! });
      assert(mask && otherMask);
      expect(mask.salt).not.toEqual(otherMask.salt);
      expect(mask.commitments[0]).not.toEqual(otherMask.commitments[0]);
      expect(await matchChannels(mask, actor, [channels[1], "unrelated"])).toEqual([channels[1]]);
      expect(await matchChannels(mask, "another-author", channels)).toEqual([]);
    });

    test("rejects an older or unknown attestation format", async () => {
      const stored = dagCborEncode({ v: value, c: [randomBytes(64)], n: randomBytes(32) });
      const hash = await new ContentAddresses().register(CONTENT_ADDRESS_METHOD_SHA256, stored);
      const url = encodeObjectUrl(actor, await new StringEncoder().encode(STRING_ENCODER_METHOD_BASE64URL, hash));
      await expect(objectEncoding.validate({ actor, url, value, channels }, stored)).rejects.toThrow();
    });

    test("validate private", async () => {
      await objectEncoding.validate(object, objectBytes, {
        allowedTickets,
      });

      for (const [index, recipient] of allowed.entries()) {
        const copy = JSON.parse(JSON.stringify(object)) as GraffitiObjectBase;
        const masked = maskGraffitiObject(copy, [], recipient);
        await objectEncoding.validate(masked, objectBytes, {
          recipient: recipient,
          allowedTicket: allowedTickets[index],
        });
        await expect(objectEncoding.validate(masked, objectBytes, {
          recipient, allowedTicket: allowedTickets[(index + 1) % allowedTickets.length],
        })).rejects.toThrow();
      }
    });

    test("binds the announced record kind to the stored kind", async () => {
      const encoded = await objectEncoding.encode<{}>({ value: {}, channels: [] }, actor, RECORD_KIND_MEDIA);
      const stored = dagCborDecode(encoded.objectBytes);
      expect(stored).toHaveProperty("r", 1);
      expect(stored).not.toHaveProperty("kind");
      await expect(objectEncoding.validate(encoded.object, encoded.objectBytes, undefined, RECORD_KIND_MEDIA))
        .resolves.toMatchObject({ commitments: [] });
      for (const kind of [undefined, RECORD_KIND_OBJECT] as const) {
        await expect(objectEncoding.validate(encoded.object, encoded.objectBytes, undefined, kind))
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
          wrongObjectBytes,
          {
            allowedTickets,
          },
        ),
      ).rejects.toThrow();
    });

    test("missing allowed tickets", async () => {
      await expect(
        objectEncoding.validate(object, objectBytes),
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
        objectEncoding.validate(object, objectBytes, {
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
          objectBytes,
          {
            allowedTickets,
          },
        ),
      ).rejects.toThrow();
    });
  });
}
