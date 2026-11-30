import { cbc, ctr } from "@noble/ciphers/aes.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { Binary, Double, Long, deserialize, serialize } from "bson";
import load, { type MongoCryptModule, type Primitive } from "../../../vendor/libmongocrypt.mjs";

// libmongocrypt owns the query protocol and key wrapping. Its public crypto
// hooks are synchronous; use the same AES modes without adding a padding layer.
const primitive: Primitive = (operation, key, iv, input, output) => {
  try {
    let result: Uint8Array;
    switch (operation) {
      case 0: result = cbc(key, iv, { disablePadding: true }).encrypt(input); break;
      case 1: result = cbc(key, iv, { disablePadding: true }).decrypt(input); break;
      case 2: result = ctr(key, iv).encrypt(input); break;
      case 3: result = hmac(sha512, key, input); break;
      case 4: result = hmac(sha256, key, input); break;
      case 5: result = sha256(input); break;
      case 6: crypto.getRandomValues(output); return output.length;
      default: return -1;
    }
    output.set(result);
    result.fill(0);
    return result.length;
  } catch {
    return -1;
  }
};

let runtime: Promise<MongoCryptModule> | undefined;
const rangeOptions = serialize({ sparsity: Long.fromInt(2) });
export type RangeOp = "$lt" | "$lte" | "$gt" | "$gte";
export type ChannelKeyDocs = [Uint8Array, Uint8Array];

type WrappedKey = { bytes: Uint8Array; id: Uint8Array };
function parseKey(bytes: Uint8Array): WrappedKey {
  if (!(bytes instanceof Uint8Array) || bytes.length > 4096) throw new Error("Invalid wrapped search key");
  const doc = deserialize(bytes);
  if (!(doc._id instanceof Binary) || doc._id.sub_type !== Binary.SUBTYPE_UUID || doc._id.length() !== 16 ||
      doc.masterKey?.provider !== "local" || !(doc.keyMaterial instanceof Binary) ||
      doc.keyMaterial.sub_type !== Binary.SUBTYPE_DEFAULT || doc.keyMaterial.length() !== 160) {
    throw new Error("Invalid wrapped search key");
  }
  return { bytes, id: doc._id.value() };
}

function withInputs<T>(wasm: MongoCryptModule, inputs: Uint8Array[], use: (pointers: number[]) => T): T {
  const pointers: number[] = [];
  try {
    for (const bytes of inputs) {
      const ptr = wasm._malloc(bytes.length || 1);
      if (!ptr) throw new Error("Out of WebAssembly memory");
      pointers.push(ptr);
      wasm.HEAPU8.set(bytes, ptr);
    }
    return use(pointers);
  } finally {
    pointers.forEach((ptr, i) => {
      wasm.HEAPU8.fill(0, ptr, ptr + inputs[i].length);
      wasm._free(ptr);
    });
  }
}

/** Keep a native explicit-encryption context only for the duration of a request. */
export class ExplicitEncryption {
  private keys?: [WrappedKey, WrappedKey];
  private constructor(private readonly wasm: MongoCryptModule, private handle: number) {}

  static async open(wrappingKey: Uint8Array) {
    if (wrappingKey.length !== 96) throw new Error("A local MongoDB wrapping key is 96 bytes");
    const wasm = await (runtime ??= load({ primitive }).catch(error => { runtime = undefined; throw error; }));
    const handle = withInputs(wasm, [wrappingKey], ([key]) => wasm._qe_open(key));
    if (!handle) throw new Error(wasm.UTF8ToString(wasm._qe_error()));
    return new ExplicitEncryption(wasm, handle);
  }

  close() {
    if (this.handle) this.wasm._qe_close(this.handle);
    this.handle = 0;
  }

  private output(ptr: number) {
    const wasm = this.wasm;
    if (!ptr) throw new Error(wasm.UTF8ToString(wasm._qe_error()));
    try {
      const size = new DataView(wasm.HEAPU8.buffer).getUint32(ptr, true);
      return wasm.HEAPU8.slice(ptr, ptr + size);
    } finally {
      wasm._free(ptr);
    }
  }

  createKeys(): ChannelKeyDocs {
    if (!this.handle) throw new Error("Encrypted search context is closed");
    return [this.output(this.wasm._qe_create_key(this.handle)), this.output(this.wasm._qe_create_key(this.handle))];
  }

  useKeys(docs: ChannelKeyDocs) { this.keys = [parseKey(docs[0]), parseKey(docs[1])]; }

  private transform(mode: number, value: unknown) {
    if (!this.handle || !this.keys) throw new Error("No open channel key");
    const key = this.keys[mode < 2 ? 0 : 1];
    const input = serialize({ v: value });
    return withInputs(this.wasm, [key.id, key.bytes, input, rangeOptions], ([id, doc, val, options]) => {
      const out = this.wasm._qe_transform(this.handle, mode, id, doc, key.bytes.length, val, input.length, options, rangeOptions.length);
      return deserialize(this.output(out)).v;
    });
  }

  term(value: string, find: boolean): Uint8Array { return this.transform(find ? 1 : 0, value).value(); }
  number(value: number): Uint8Array { return this.transform(2, new Double(value)).value(); }
  bound(op: RangeOp, value: number): Uint8Array {
    const expression = { $and: [{ n: { [op]: new Double(value) } }] };
    return this.transform(3, expression).$and[0].n[op].value();
  }
}
