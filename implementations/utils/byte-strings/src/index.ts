import { isGraffitiByteString, type GraffitiObjectBase } from "@graffiti-garden/api";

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
    } else if (item !== null && typeof item === "object") {
      Reflect.set(copy, key, copyByteStrings(item, isByteString, visit));
    }
  }
  return copy;
}

/** Replace each Blob in a copy of a Graffiti value with its bytes. */
export async function valueWithByteArrays(
  value: GraffitiObjectBase["value"],
  maxBytes = Infinity,
): Promise<GraffitiObjectBase["value"]> {
  const reads: Array<() => Promise<void>> = [];
  const copy = copyByteStrings(value, isGraffitiByteString, (blob, replace) => {
    maxBytes -= blob.size;
    if (maxBytes < 0) throw new Error("The object is too large");
    reads.push(async () => replace(new Uint8Array(await blob.arrayBuffer())));
  });
  // Check the combined size before reading any Blob.
  for (const read of reads) await read();
  return copy;
}

/** Replace decoded byte arrays in a copy of a Graffiti value with Blobs. */
export function valueWithBlobs(value: GraffitiObjectBase["value"]): GraffitiObjectBase["value"] {
  return copyByteStrings(value, ArrayBuffer.isView, (bytes, replace) => {
    replace(new Blob([bytes as ArrayBufferView<ArrayBuffer>]));
  });
}
