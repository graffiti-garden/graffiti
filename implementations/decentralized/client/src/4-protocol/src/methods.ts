// Defaults for new records. Readers recover the methods from the stored bytes.
// TODO: get these from the actor's DID document.
const hmac = "hmac:sha2-256";

export const primitiveMethods = {
  contentAddress: "sha2-256",
  channelAttestation: hmac,
  allowedAttestation: hmac,
  // Senders and readers must derive the same personal inbox lookup key.
  personalChannelMask: hmac,
} as const;

export const encodingMethods = {
  string: "base64url",
  storageRecord: "dag-cbor-v1",
  inboxPayload: "dag-cbor-v1",
} as const;
