import type { StringEncoder as API } from "../../../index.js";

// https://github.com/multiformats/multibase/blob/master/multibase.csv
const STRING_ENCODER_METHOD_BASE64URL = "base64url";
const STRING_ENCODER_PREFIX_BASE64URL = "u";

function encodeBase64Url(binary: string) {
  const encoded = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return STRING_ENCODER_PREFIX_BASE64URL + encoded;
}

export class StringEncoder implements API {
  async encode(method: string, bytes: Uint8Array): Promise<string> {
    if (method !== STRING_ENCODER_METHOD_BASE64URL) {
      throw new Error(`Unsupported string encoding method: ${method}`);
    }
    // Limit the number of arguments in each call for large byte arrays.
    const chunkSize = 8192;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return encodeBase64Url(binary);
  }

  async decode(base64Url: string): Promise<Uint8Array> {
    if (!base64Url.startsWith(STRING_ENCODER_PREFIX_BASE64URL)) {
      throw new Error(`Unsupported string encoding prefix: ${base64Url[0]}`);
    }
    const base64 = base64Url.slice(1).replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64);
    // atob also accepts padding, whitespace and nonzero unused bits.
    if (encodeBase64Url(binary) !== base64Url)
      throw new Error("Noncanonical base64url encoding");
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  }
}
