import { decode } from "@ipld/dag-cbor";
import { custom, literal } from "zod/mini";
import type { RecordKind } from "../index.js";

const DAG_CBOR_V1 = 0x01;

// The same record kind has the same number in the bucket and the inbox.
export const recordKinds = ["object", "media"] as const;
export const RecordKindCodeSchema = literal([0, 1]);

export function encodeRecordKind(kind: RecordKind) {
  return RecordKindCodeSchema.parse(recordKinds.indexOf(kind));
}

export const ByteStringSchema = custom<Uint8Array>(
  (value) => value instanceof Uint8Array,
);

export function requireDagCborV1(method: string) {
  if (method !== "dag-cbor-v1")
    throw new Error(`Unsupported encoding method: ${method}`);
}

export function prefixDagCborV1(body: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + body.byteLength);
  bytes[0] = DAG_CBOR_V1;
  bytes.set(body, 1);
  return bytes;
}

export function decodeDagCborV1(bytes: Uint8Array): unknown {
  if (bytes[0] !== DAG_CBOR_V1)
    throw new Error(`Unrecognized DAG-CBOR format: ${bytes[0]}`);
  return decode(bytes.subarray(1));
}
