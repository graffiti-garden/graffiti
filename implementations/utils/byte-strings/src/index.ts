import { isGraffitiByteString, type GraffitiObjectBase } from "@graffiti-garden/api";

// The same Blob can be encoded for storage and several recipients. Share its
// read, but let GC reclaim the buffer while the application keeps the Blob.
const blobBytes = new WeakMap<Blob, WeakRef<Promise<Uint8Array>>>();

function readBlob(blob: Blob): Promise<Uint8Array> {
  let bytes = blobBytes.get(blob)?.deref();
  if (!bytes) {
    bytes = blob.arrayBuffer().then(buffer => new Uint8Array(buffer)).catch(error => {
      blobBytes.delete(blob);
      throw error;
    });
    blobBytes.set(blob, new WeakRef(bytes));
  }
  return bytes;
}

// A visitor can replace a byte string immediately or after reading a Blob.
function copyByteStrings<T>(
  value: object,
  isByteString: (item: unknown) => item is T,
  visit: (bytes: T, replace: (replacement: Blob | Uint8Array) => void) => void,
): object {
  const copy = Array.isArray(value) ? Array.from(value) : { ...value };
  for (const [key, item] of Object.entries(copy)) {
    if (isByteString(item)) {
      visit(item, (replacement) => Reflect.set(copy, key, replacement));
    } else if (item !== null && typeof item === "object" &&
        (Array.isArray(item) || Object.prototype.toString.call(item) === "[object Object]")) {
      Reflect.set(copy, key, copyByteStrings(item, isByteString, visit));
    }
  }
  return copy;
}

/** Replace each Blob in a copy of a Graffiti value with its bytes. */
export async function valueWithByteArrays(
  value: GraffitiObjectBase["value"],
  maxBytes = Infinity,
  readBlob: (blob: Blob) => Promise<Uint8Array> = async blob => new Uint8Array(await blob.arrayBuffer()),
): Promise<GraffitiObjectBase["value"]> {
  const reads: Array<() => Promise<void>> = [];
  const copy = copyByteStrings(value, isGraffitiByteString, (blob, replace) => {
    maxBytes -= blob.size;
    if (maxBytes < 0) throw new Error("The object is too large");
    reads.push(async () => replace(await readBlob(blob)));
  });
  // Check the combined size before reading any Blob.
  for (const read of reads) await read();
  return copy;
}

/** Replace decoded byte arrays in a copy of a Graffiti value with Blobs. */
export function valueWithBlobs(
  value: GraffitiObjectBase["value"],
  makeBlob: (bytes: ArrayBufferView<ArrayBuffer>) => Blob = bytes => new Blob([bytes]),
): GraffitiObjectBase["value"] {
  return copyByteStrings(value, ArrayBuffer.isView, (bytes, replace) => {
    replace(makeBlob(bytes as ArrayBufferView<ArrayBuffer>));
  });
}

/** Encode Graffiti data with native CBOR byte strings for Blobs. */
export async function encodeWithBlobs(data: unknown, maxBytes = Infinity) {
  // Visiting the root as an array item handles scalars and byte strings too.
  const [value] = await valueWithByteArrays([data], maxBytes, readBlob) as unknown[];
  const { encode } = await import("@ipld/dag-cbor");
  return encode(value) as Uint8Array<ArrayBuffer>;
}

/** Takes ownership of byte strings from a freshly decoded CBOR object value. */
export function blobsFromDecodedValue(value: GraffitiObjectBase["value"]): Record<string, unknown> {
  return valueWithBlobs(value, view => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const blob = new Blob([bytes]);
    blobBytes.set(blob, new WeakRef(Promise.resolve(bytes)));
    return blob;
  });
}
