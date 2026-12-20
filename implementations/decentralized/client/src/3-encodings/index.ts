import type { GraffitiObjectBase } from "@graffiti-garden/api";

/**
 * Represent arbitrary bytes as a string that identifies its encoding.
 */
export interface StringEncoder {
  /**
   * Encode bytes as a string.
   *
   * For a given method, inputs of equal byte length produce URL-safe
   * strings of equal length. These strings require no further escaping
   * in a Graffiti object URL.
   *
   * @returns A string that {@link decode} can convert back to the original bytes.
   * @throws If the encoding method is unsupported.
   */
  encode(
    /**
     * The [multibase method](https://github.com/multiformats/multibase/blob/master/multibase.csv)
     * used to encode the bytes, such as "base64url". This method is
     * embedded in the output string. The exposure of a method provides
     * future-proofing: if a new encoding implementation is used,
     * its output can be differentiated from existing encodings.
     */
    method: string,
    /**
     * The bytes to encode.
     */
    bytes: Uint8Array,
  ): Promise<string>;

  /**
   * Decode a string using the method identified by its prefix.
   *
   * @returns The original bytes.
   * @throws If the encoding prefix is unrecognized or the string is not canonical.
   */
  decode(
    /**
     * A string produced by {@link encode}.
     */
    encoded: string,
  ): Promise<Uint8Array>;
}

/**
 * Distinguishes an ordinary Graffiti object from a media descriptor.
 */
export type RecordKind = "object" | "media";

/**
 * A storage record may add up to 32 KiB to the encoded value for framing,
 * the channel attestation and recipient attestations. The value itself can be larger.
 *
 * With the current HMAC attestations, this fits about 1,000 channels,
 * 900 recipients, or 480 of each.
 */
export const MAX_STORAGE_OVERHEAD = 32 * 1024;

/**
 * The data stored in the author's bucket. Its encoded bytes determine
 * the content address in the object's URL.
 */
export interface StorageRecord {
  /**
   * Whether the value is an object or a media descriptor, when specified.
   */
  kind?: RecordKind;
  /**
   * The object's value, including any binary data.
   */
  value: GraffitiObjectBase["value"];
  /**
   * The author's attestation of the object's channels, including the empty set.
   */
  channelAttestation: Uint8Array;
  /**
   * One attestation per recipient, in allowed-list order. Omit this field
   * for a public object. An empty array means only the author has access.
   */
  allowedAttestations?: Uint8Array[];
}

/**
 * Convert a storage record to and from the bytes kept in a bucket.
 */
export interface StorageRecordEncoder {
  /**
   * Encode the record using the specified method.
   *
   * @returns The bytes to store and use to compute the content address.
   * @throws `GraffitiErrorTooLarge` if the overhead exceeds {@link MAX_STORAGE_OVERHEAD}.
   * @throws If the method is unsupported or the value cannot be encoded.
   */
  encode(
    /**
     * The encoding method. The first byte of the record identifies this method.
     */
    method: string,
    /**
     * The value, record kind, and attestations to store in the bucket.
     */
    record: StorageRecord,
  ): Promise<Uint8Array>;

  /**
   * Decode a stored record using the method identified by its first byte.
   *
   * @returns The record with byte strings in its value restored as Blobs.
   * The channel attestation and allowed attestations are byte arrays.
   * @throws `GraffitiErrorTooLarge` if the overhead exceeds {@link MAX_STORAGE_OVERHEAD}.
   * @throws If the record is malformed or its method is unsupported.
   */
  decode(
    /**
     * The bytes retrieved from the storage bucket.
     */
    bytes: Uint8Array,
  ): StorageRecord;
}

/**
 * A Graffiti object URL identifies the author and the contents of a storage record.
 * Its spelling is canonical. Moving the same bytes to another bucket or
 * changing their storage key leaves the URL unchanged.
 */
export interface ObjectUrlEncoder {
  /**
   * Combine an actor and the content address of a record into its Graffiti URL.
   *
   * @returns The object's URL.
   */
  encode(
    /**
     * The actor who owns the record's storage bucket.
     */
    actor: string,
    /**
     * The string encoding of the record's content address.
     */
    contentAddress: string,
  ): string;

  /**
   * Recover the two components of a Graffiti URL.
   *
   * @returns The actor and encoded content address passed to {@link encode}.
   * @throws If the URL is malformed, uses a noncanonical spelling or has
   *   an unrecognized scheme.
   */
  decode(
    /**
     * An object URL produced by {@link encode}.
     */
    objectUrl: string,
  ): { actor: string; contentAddress: string };
}

/** How to retrieve a {@link StorageRecord} from the author's bucket. */
export interface StorageReference {
  /**
   * The key under which the author stored the record.
   */
  key: string;
  /**
   * The byte length of the encoded record, including its format byte.
   */
  size: number;
}

/**
 * An announcement identifying that an object has been posted or deleted.
 * All announcements carry the object's URL. Post announcement also carry
 * a {@link StorageReference} to find the object and additional fields disclosed
 * specifically to the announced reader.
 */
export type InboxPayload =
  | {
      objectUrl: string;
      storageReference?: never;
      kind?: never;
      channels?: never;
      allowed?: never;
    }
  | {
      /**
       * The Graffiti URL identifying the actor and the content address of the stored record.
       */
      objectUrl: string;
      /**
       * Where to fetch the record. Check the bytes against the content address
       * in the URL before trusting them.
       */
      storageReference: StorageReference;
      /**
       * Whether this refers to an ordinary object or a media descriptor, when specified.
       */
      kind?: RecordKind;
      /**
       * Channel names disclosed to this reader. Their membership is verified against
       * the channel attestation in the stored record.
       */
      channels?: string[];
      /**
       * Omit this field or use null for a public object.
       * The author receives every actor and ticket in attestation order.
       * An empty list means only the author can read the object.
       * A recipient receives just their own actor and ticket, with the index
       * of the corresponding attestation in the stored record.
       */
      allowed?:
        | null
        | { actor: string; ticket: Uint8Array }[]
        | { actor: string; ticket: Uint8Array; index: number };
    };

/**
 * Convert an inbox payload to and from the bytes sent with an announcement.
 */
export interface InboxPayloadEncoder {
  /**
   * Encode an object URL and its optional storage reference.
   *
   * @returns The bytes to send as the inbox payload.
   * @throws If the method is unsupported or the payload is malformed.
   */
  encode(
    /**
     * The encoding method. The first byte of the payload identifies this method.
     */
    method: string,
    /**
     * The announcement or deletion hint visible to the reader.
     */
    payload: InboxPayload,
  ): Uint8Array;

  /**
   * Decode an inbox payload using the method identified by its first byte.
   *
   * @returns The object URL and, for a stored object, its storage reference
   *   and the fields disclosed to this reader. The protocol checks the
   *   author's bucket before trusting the announcement.
   * @throws If the payload is malformed or its method is unsupported.
   */
  decode(
    /**
     * The bytes received from an inbox.
     */
    bytes: Uint8Array,
  ): InboxPayload;
}
