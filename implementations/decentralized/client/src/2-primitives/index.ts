export interface StringEncoder {
  encode(method: string, bytes: Uint8Array): Promise<string>;
  decode(encoded: string): Promise<Uint8Array>;
}

export interface ContentAddresses {
  register(method: string, data: Uint8Array): Promise<Uint8Array>;
  getMethod(address: Uint8Array): Promise<string>;
}

export interface ChannelAttestations {
  register(method: string, channel: string): Promise<Uint8Array>;
  getMethod(channelPublicId: Uint8Array): Promise<string>;
  attest(method: string, actor: string, channel: string): Promise<{
    attestation: Uint8Array;
    channelPublicId: Uint8Array;
  }>;
  validate(attestation: Uint8Array, actor: string, channelPublicId: Uint8Array): Promise<boolean>;
}

export interface AllowedAttestations {
  attest(method: string, actor: string): Promise<{ attestation: Uint8Array; ticket: Uint8Array }>;
  validate(attestation: Uint8Array, actor: string, ticket: Uint8Array): Promise<boolean>;
}
