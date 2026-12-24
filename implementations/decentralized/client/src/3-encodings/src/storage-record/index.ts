import { GraffitiErrorTooLarge } from "@graffiti-garden/api";
import { byteArraysToBlobs, graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { encode } from "@ipld/dag-cbor";
import {
  array,
  looseObject,
  optional,
  strictObject,
  type infer as Infer,
} from "zod/mini";
import {
  MAX_STORAGE_OVERHEAD,
  type StorageRecord,
  type StorageRecordEncoder as API,
} from "../../index.js";
import {
  ByteStringSchema,
  RecordKindCodeSchema,
  encodeRecordKind,
  recordKinds,
  requireDagCborV1,
  prefixDagCborV1,
  decodeDagCborV1,
} from "../dag-cbor.js";

const StorageRecordSchema = strictObject({
  r: optional(RecordKindCodeSchema),
  v: looseObject({}),
  c: ByteStringSchema,
  a: optional(array(ByteStringSchema)),
});

function checkOverhead(record: Omit<Infer<typeof StorageRecordSchema>, "v">) {
  // The one-byte CBOR null stands in for the one-byte format prefix. This
  // counts all the field names without reading or copying any value blobs.
  const overhead = encode({ ...record, v: null }).byteLength;
  if (overhead > MAX_STORAGE_OVERHEAD)
    throw new GraffitiErrorTooLarge("Storage record metadata exceeds 32 KiB");
}

export class StorageRecordEncoder implements API {
  async encode(method: string, record: StorageRecord) {
    requireDagCborV1(method);
    const fields = {
      ...(record.kind === undefined ? {} : { r: encodeRecordKind(record.kind) }),
      c: record.channelAttestation,
      ...(record.allowedAttestations === undefined
        ? {}
        : { a: record.allowedAttestations }),
    };
    checkOverhead(fields);
    return prefixDagCborV1(await graffitiToCBOR({ ...fields, v: record.value }));
  }

  decode(bytes: Uint8Array): StorageRecord {
    const record = StorageRecordSchema.parse(decodeDagCborV1(bytes));
    if (bytes.byteLength > MAX_STORAGE_OVERHEAD) checkOverhead(record);
    return {
      kind: record.r === undefined ? undefined : recordKinds[record.r],
      value: byteArraysToBlobs(record.v),
      channelAttestation: record.c,
      allowedAttestations: record.a,
    };
  }
}
