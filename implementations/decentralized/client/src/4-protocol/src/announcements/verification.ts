import type { GraffitiObjectBase } from "@graffiti-garden/api";
import type { InboxPayload, ObjectUrlEncoder } from "../../../3-encodings/index.js";

/** This message is untrustworthy. Other messages in the same inbox can still be read. */
export class InvalidAnnouncement extends Error {}

/**
 * A regular announcement with the actor and content address decoded from its URL.
 * Deletion hints are excluded because they have no record.
 */
export type DecodedAnnouncement = Required<InboxPayload> &
  ReturnType<ObjectUrlEncoder["decode"]>;

/**
 * Combine the verified bucket value with the fields disclosed by this inbox copy.
 */
export function objectFromDecodedAnnouncement(
  { objectUrl, actor, record }: DecodedAnnouncement,
  value: GraffitiObjectBase["value"],
): GraffitiObjectBase {
  const { allowed, channels = [] } = record;
  // Channel attestations describe a set, including when an inbox repeats a name.
  const object: GraffitiObjectBase = {
    url: objectUrl,
    actor,
    channels: [...new Set(channels)],
    value,
  };
  if (Array.isArray(allowed)) object.allowed = allowed.map(({ actor }) => actor);
  else if (allowed === null) object.allowed = null;
  else if (allowed !== undefined) object.allowed = [allowed.actor];
  return object;
}

/**
 * Match each disclosed recipient with their ticket and the corresponding
 * stored attestation. A recipient can see just their own entry.
 */
export function* pairTicketsWithAttestations(
  allowed: DecodedAnnouncement["record"]["allowed"],
  attestations: Uint8Array[] | undefined,
  recipient?: string | null,
) {
  if (!allowed) {
    if (attestations)
      throw new Error("Object is private but no recipient info provided");
    return;
  }
  if (!attestations) throw new Error("Object is public but thought to be private");

  const single = !Array.isArray(allowed);
  if (single && allowed.actor !== recipient)
    throw new Error("Recipient not in object allowed list");
  if (!single && allowed.length !== attestations.length)
    throw new Error("Recipient count does not match stored attestations");

  const recipients = single ? [allowed] : allowed;
  for (const [i, { actor, ticket }] of recipients.entries()) {
    const attestation = attestations[single ? allowed.index : i];
    if (!attestation) throw new Error("Missing allowed attestation for recipient");
    yield { actor, ticket, attestation };
  }
}
