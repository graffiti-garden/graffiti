import type * as API from "../index.js";
import * as adapters from "../src/index.js";

// Include multi-code-point Unicode in actor and channel fixtures.
export const randomString = () => `${crypto.randomUUID()}👩🏽‍❤️‍💋‍👩🏻🫱🏼‍🫲🏿`;

interface Fixture<T> {
  create(): T;
  methods: string[];
}

export const stringEncodersFixtures: Fixture<API.StringEncoder>[] = [{
  create: () => new adapters.StringEncoder(),
  methods: [adapters.STRING_ENCODER_METHOD_BASE64URL],
}];

export const contentAddressesFixtures: Fixture<API.ContentAddresses>[] = [{
  create: () => new adapters.ContentAddresses(),
  methods: [adapters.CONTENT_ADDRESS_METHOD_SHA256],
}];

export const channelAttestationsFixtures: Fixture<API.ChannelAttestations>[] = [{
  create: () => new adapters.ChannelAttestations(),
  methods: [adapters.CHANNEL_ATTESTATION_METHOD_SHA256_ED25519],
}];

export const allowedAttestationsFixtures: Fixture<API.AllowedAttestations>[] = [{
  create: () => new adapters.AllowedAttestations(),
  methods: [adapters.ALLOWED_ATTESTATION_METHOD_HMAC_SHA256],
}];
