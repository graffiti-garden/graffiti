import { decode } from "@ipld/dag-cbor";
import { custom } from "zod/mini";

const DAG_CBOR_V1 = 0x01;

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
