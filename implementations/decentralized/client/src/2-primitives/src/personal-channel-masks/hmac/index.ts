import { encode } from "@ipld/dag-cbor";
import { concatBytes } from "@noble/hashes/utils.js";
import type { PersonalChannelMasks as API } from "../../../index.js";
import { hmacFor } from "../../hmac.js";

export class PersonalChannelMasks implements API {
  async mask(method: string, recipient: string, channel: string) {
    const mac = hmacFor(method);
    // Length-prefix the channel with CBOR so HMAC key padding cannot conflate
    // a channel with the same name followed by a zero byte.
    const tag = await mac.digest(
      encode(channel),
      encode(["graffiti/personal-channel/v1", recipient]),
    );
    return concatBytes(mac.prefix, tag);
  }

  async getMethod(mask: Uint8Array) {
    const mac = hmacFor(mask);
    if (mask.length !== mac.prefix.length + mac.size)
      throw new Error("Invalid personal channel mask length");
    return mac.method;
  }
}
