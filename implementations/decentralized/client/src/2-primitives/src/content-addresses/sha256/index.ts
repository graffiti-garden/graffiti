import { concatBytes } from "@noble/hashes/utils.js";
import type { ContentAddresses as API } from "../../../index.js";
import { multihash } from "../../multihash.js";

// A content address is a full multihash, including the digest length.
const hash = multihash("sha2-256");
const prefix = Uint8Array.of(...hash.code, hash.digest.outputLen);

export class ContentAddresses implements API {
  async register(method: string, data: Uint8Array) {
    if (method !== hash.name)
      throw new Error(`Unsupported content address method: ${method}`);

    return concatBytes(prefix, await hash.digest(data));
  }

  async getMethod(address: Uint8Array) {
    if (
      address.length !== prefix.length + hash.digest.outputLen ||
      !prefix.every((byte, i) => address[i] === byte)
    )
      throw new Error("Unrecognized content address format");
    return hash.name;
  }
}
