import type { JSONSchema } from "json-schema-to-ts";
import type {
  Graffiti,
  GraffitiObject,
  GraffitiObjectBase,
  GraffitiPostObject,
} from "@graffiti-garden/api";
import { isPostedObject, graffitiToCBOR, cloneGraffitiData, objectSize } from "@graffiti-garden/api/utilities";
import type { ChannelAttestations } from "../2-primitives/3-channel-attestations";
import type { AllowedAttestations } from "../2-primitives/4-allowed-attestations";
import {
  CONTENT_ADDRESS_METHOD_SHA256,
  type ContentAddresses,
} from "../2-primitives/2-content-addresses";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  encode as dagCborEncode,
  decode as dagCborDecode,
} from "@ipld/dag-cbor";
import {
  type infer as infer_,
  array,
  custom,
  literal,
  looseObject,
  optional,
  strictObject,
} from "zod/mini";
import { CHANNEL_ATTESTATION_METHOD_SHA256_ED25519 } from "../2-primitives/3-channel-attestations";
import { ALLOWED_ATTESTATION_METHOD_HMAC_SHA256 } from "../2-primitives/4-allowed-attestations";
import {
  STRING_ENCODER_METHOD_BASE64URL,
  type StringEncoder,
} from "../2-primitives/1-string-encoding";

// Objects have a max size of 32kb
// If each channel and allowed actor takes 32 bytes
// of space (i.e. they are hashed with 256 bit security)
// then this means that the combined number of channels
// and recipients of object has cannot exceed one thousand.
// This seems like a reasonable limit and on par with
// signal's group chat limit of 1000
export const MAX_OBJECT_SIZE_BYTES = 32 * 1024;

export interface EncodedObject<Schema extends JSONSchema = {}> {
  object: GraffitiObject<Schema>;
  tags: Uint8Array[];
  objectBytes: Uint8Array;
  allowedTickets?: Uint8Array[];
}

export class ObjectEncoding {
  constructor(
    protected readonly primitives: {
      readonly stringEncoder: StringEncoder;
      readonly channelAttestations: ChannelAttestations;
      readonly allowedAttestations: AllowedAttestations;
      readonly contentAddresses: ContentAddresses;
    },
  ) {}

  async encode<Schema extends JSONSchema>(
    partialObject: GraffitiPostObject<Schema>,
    actor: string,
    kind?: RecordKind,
  ): Promise<EncodedObject<Schema>> {
    partialObject = cloneGraffitiData(partialObject);

    const uniqueChannels = [...new Set(partialObject.channels)];

    // Create a verifiable attestation that the actor
    // knows the included channels without
    // directly revealing any channel to anyone who doesn't
    // know the channel already
    const channelAttestationAndPublicIds = await Promise.all(
      uniqueChannels.map((channel) =>
        this.primitives.channelAttestations.attest(
          // TODO: get this from the DID document of the actor
          CHANNEL_ATTESTATION_METHOD_SHA256_ED25519,
          actor,
          channel,
        ),
      ),
    );
    const channelAttestations = channelAttestationAndPublicIds.map(
      (c) => c.attestation,
    );
    const channelPublicIds = channelAttestationAndPublicIds.map(
      (c) => c.channelPublicId,
    );

    const objectData: infer_<typeof ObjectDataSchema> = {
      ...(kind === undefined ? {} : { [RECORD_KIND_KEY]: kind }),
      [VALUE_PROPERTY]: partialObject.value,
      [CHANNEL_ATTESTATIONS_PROPERTY]: channelAttestations,
      [NONCE_PROPERTY]: randomBytes(32),
    };

    let allowedTickets: Uint8Array[] | undefined = undefined;

    // If the object is private...
    if (Array.isArray(partialObject.allowed)) {
      // Create an attestation that the object's allowed list
      // includes the given actors, without revealing the
      // presence of an actor on the list to anyone except
      // that actor themselves. Each actor will receive a
      // "ticket" that they can use to verify their own membership
      // on the allowed list.
      const allowedAttestations = await Promise.all(
        partialObject.allowed.map(async (allowedActor) =>
          this.primitives.allowedAttestations.attest(
            // TODO: get this from the DID document of the actor
            ALLOWED_ATTESTATION_METHOD_HMAC_SHA256,
            allowedActor,
          ),
        ),
      );
      objectData[ALLOWED_ATTESTATIONS_PROPERTY] = allowedAttestations.map(
        (a) => a.attestation,
      );
      allowedTickets = allowedAttestations.map((a) => a.ticket);
    }

    // Encode the mixed JSON/binary data using CBOR
    const objectBytes = await graffitiToCBOR(objectData, { maxBytes: MAX_OBJECT_SIZE_BYTES });

    // Compute a public identifier (hash) of the object data
    const objectContentAddressBytes =
      await this.primitives.contentAddresses.register(
        // TODO: get this from the DID document of the actor
        CONTENT_ADDRESS_METHOD_SHA256,
        objectBytes,
      );
    const objectContentAddress = await this.primitives.stringEncoder.encode(
      STRING_ENCODER_METHOD_BASE64URL,
      objectContentAddressBytes,
    );
    // Use it to compute the object's URL
    const objectUrl = encodeObjectUrl(actor, objectContentAddress);

    const tags = [new TextEncoder().encode(objectUrl), ...channelPublicIds];

    const object: GraffitiObject<Schema> = {
      value: partialObject.value,
      channels: uniqueChannels,
      url: objectUrl,
      actor,
      ...(partialObject.allowed
        ? {
            allowed: partialObject.allowed,
          }
        : {}),
    } as GraffitiObject<Schema>;

    // Return object URL and allowed secrets
    return {
      object,
      tags,
      objectBytes,
      ...(allowedTickets ? { allowedTickets } : {}),
    };
  }

  async validate(
    object: GraffitiObjectBase,
    tags: Uint8Array[],
    objectBytes: Uint8Array,
    privateObjectInfo?:
      | {
          recipient: string;
          allowedTicket: Uint8Array;
          allowedIndex: number;
        }
      | {
          allowedTickets: Uint8Array[];
        },
    kind?: RecordKind,
  ): Promise<void> {
    if (objectBytes.byteLength > MAX_OBJECT_SIZE_BYTES) {
      throw new Error("Object is too big");
    }
    const { actor, contentAddress } = decodeObjectUrl(object.url);
    if (actor !== object.actor) {
      throw new Error("Object actor does not match URL actor");
    }

    const objectUrlTag = tags.at(0);
    if (!objectUrlTag) {
      throw new Error("No object URL tag");
    }
    if (new TextDecoder().decode(objectUrlTag) !== object.url) {
      throw new Error("Object URL tag does not match object URL");
    }
    const channelPublicIds = tags.slice(1);

    // Make sure the object content address matches the object content
    const contentAddressBytes =
      await this.primitives.stringEncoder.decode(contentAddress);
    const contentAddressMethod =
      await this.primitives.contentAddresses.getMethod(contentAddressBytes);
    const expectedContentAddress =
      await this.primitives.contentAddresses.register(
        contentAddressMethod,
        objectBytes,
      );
    if (
      expectedContentAddress.length !== contentAddressBytes.length ||
      !expectedContentAddress.every((b, i) => b === contentAddressBytes[i])
    ) {
      throw new Error("Content address is invalid");
    }

    // Convert the raw object data from CBOR
    // back to a javascript object
    const objectDataUnknown = dagCborDecode(objectBytes);
    const objectData = ObjectDataSchema.parse(objectDataUnknown);
    // The inbox copy must agree with the stored record, just like its value.
    if (objectData[RECORD_KIND_KEY] !== kind) throw new Error("Record kind does not match storage value");

    // And extract the values
    const value = objectData[VALUE_PROPERTY];
    const channelAttestations = objectData[CHANNEL_ATTESTATIONS_PROPERTY];
    const allowedAttestations = objectData[ALLOWED_ATTESTATIONS_PROPERTY];

    // Validate that the object's value matches
    const valueBytes = dagCborEncode(value);
    const expectedValueBytes = await graffitiToCBOR(object.value, { maxBytes: MAX_OBJECT_SIZE_BYTES });
    if (
      valueBytes.length !== expectedValueBytes.length ||
      !valueBytes.every((b, i) => b === expectedValueBytes[i])
    ) {
      throw new Error("Object value does not match storage value");
    }

    // Validate the object's channels
    if (channelAttestations.length !== channelPublicIds.length) {
      throw new Error("Not as many channel attestations and public ids");
    }
    for (const [index, attestation] of channelAttestations.entries()) {
      const channelPublicId = channelPublicIds[index];
      const isValid = await this.primitives.channelAttestations.validate(
        attestation,
        actor,
        channelPublicId,
      );
      if (!isValid) {
        throw new Error("Invalid channel attestation");
      }
    }
    if (object.channels.length) {
      // If any channels are included, they all must be included
      if (object.channels.length !== channelPublicIds.length) {
        throw new Error(
          "Number of claimed channels does not match attestations/public IDs",
        );
      }
      const channelAttestationMethod =
        await this.primitives.channelAttestations.getMethod(
          channelPublicIds[0],
        );
      const expectedChannelPublicIds = await Promise.all(
        object.channels.map((channel) =>
          this.primitives.channelAttestations.register(
            channelAttestationMethod,
            channel,
          ),
        ),
      );
      for (const [
        index,
        expectedPublicId,
      ] of expectedChannelPublicIds.entries()) {
        const actualPublicId = channelPublicIds[index];
        if (
          expectedPublicId.length !== actualPublicId.length ||
          !expectedPublicId.every((b, i) => b === actualPublicId[i])
        ) {
          throw new Error("Channel public id does not match expected");
        }
      }
    }

    // Validate the recipient
    if (privateObjectInfo) {
      if (!allowedAttestations) {
        throw new Error("Object is public but thought to be private");
      }

      let recipients: string[];
      let allowedTickets: Uint8Array[];
      let attestations: Uint8Array[];
      if ("recipient" in privateObjectInfo) {
        recipients = [privateObjectInfo.recipient];
        allowedTickets = [privateObjectInfo.allowedTicket];
        attestations = allowedAttestations.filter(
          (_, i) => i === privateObjectInfo.allowedIndex,
        );
      } else {
        recipients = [...(object.allowed ?? [])];
        allowedTickets = privateObjectInfo.allowedTickets;
        attestations = allowedAttestations;
      }

      // All recipients must be in the allowed list
      if (recipients.length !== object.allowed?.length) {
        throw new Error("Recipient count does not match object allowed list");
      }
      if (!recipients.every((r) => object.allowed?.includes(r))) {
        throw new Error("Recipient not in object allowed list");
      }

      for (const [index, recipient] of recipients.entries()) {
        const allowedTicket = allowedTickets.at(index);
        const allowedAttestation = attestations.at(index);
        if (!allowedTicket) {
          throw new Error("Missing allowed ticket for recipient");
        }
        if (!allowedAttestation) {
          throw new Error("Missing allowed attestation for recipient");
        }
        const isValid = await this.primitives.allowedAttestations.validate(
          allowedAttestation,
          recipient,
          allowedTicket,
        );

        if (!isValid) {
          throw new Error("Invalid allowed attestation for recipient");
        }
      }
    } else if (allowedAttestations) {
      throw new Error("Object is private but no recipient info provided");
    }
  }

  objectSize: Graffiti["objectSize"] = async (object, session) => {
    if (isPostedObject(object)) return objectSize(object);
    if (!session) return Infinity;
    // The multibase prefix and unpadded base64url SHA-256 multihash occupy 47 bytes.
    return objectSize({
      value: object.value,
      channels: [...new Set(object.channels)],
      ...(object.allowed ? { allowed: object.allowed } : {}),
      actor: session.actor,
      url: encodeObjectUrl(session.actor, "u" + "A".repeat(46)),
    });
  };
}

// A compact data representation of the object data
const VALUE_PROPERTY = "v";
const CHANNEL_ATTESTATIONS_PROPERTY = "c";
const ALLOWED_ATTESTATIONS_PROPERTY = "a";
const NONCE_PROPERTY = "n";

// Internal metadata, separate from the app-controlled value. Missing kinds are
// legacy records, which remain usable through either object or media methods.
// Use the same compact key and codes in stored records and inbox metadata.
export const RECORD_KIND_KEY = "r";
export const RECORD_KIND_OBJECT = 0;
export const RECORD_KIND_MEDIA = 1;
export const RecordKindSchema = literal([RECORD_KIND_OBJECT, RECORD_KIND_MEDIA]);
export type RecordKind = infer_<typeof RecordKindSchema>;

const Uint8ArraySchema = custom<Uint8Array>(
  (v): v is Uint8Array => v instanceof Uint8Array,
);

const ObjectDataSchema = strictObject({
  [RECORD_KIND_KEY]: optional(RecordKindSchema),
  [VALUE_PROPERTY]: looseObject({}),
  [CHANNEL_ATTESTATIONS_PROPERTY]: array(Uint8ArraySchema),
  [ALLOWED_ATTESTATIONS_PROPERTY]: optional(array(Uint8ArraySchema)),
  [NONCE_PROPERTY]: Uint8ArraySchema,
});

export const GRAFFITI_OBJECT_URL_PREFIX = "graffiti:";

/** Canonical components encode ? and #; a literal one begins wrapper addendums. */
export function stripGraffitiUrlAddendums(url: string) {
  if (!url.startsWith(GRAFFITI_OBJECT_URL_PREFIX)) return url;
  const boundary = url.search(/[?#]/);
  return boundary === -1 ? url : url.slice(0, boundary);
}

// Methods to encode and decode object URLs
export function encodeObjectUrlComponent(value: string) {
  const replaced = value.replace(/:/g, "!").replace(/\//g, "~");
  return encodeURIComponent(replaced);
}
export function decodeObjectUrlComponent(value: string) {
  const decoded = decodeURIComponent(value);
  return decoded.replace(/!/g, ":").replace(/~/g, "/");
}
export function encodeObjectUrl(actor: string, contentAddress: string) {
  return `${GRAFFITI_OBJECT_URL_PREFIX}${encodeObjectUrlComponent(actor)}:${encodeObjectUrlComponent(contentAddress)}`;
}
export function decodeObjectUrl(objectUrl: string) {
  if (!objectUrl.startsWith(GRAFFITI_OBJECT_URL_PREFIX)) {
    throw new Error("Invalid object URL");
  }

  const rest = objectUrl.slice(GRAFFITI_OBJECT_URL_PREFIX.length);
  const parts = rest.split(":");

  if (parts.length !== 2) {
    throw new Error("Invalid object URL format");
  }

  const [actor, contentAddress] = parts;

  return {
    actor: decodeObjectUrlComponent(actor),
    contentAddress: decodeObjectUrlComponent(contentAddress),
  };
}
