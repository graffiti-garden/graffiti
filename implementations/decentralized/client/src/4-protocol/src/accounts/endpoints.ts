import type { DIDDocument, Service } from "did-resolver";

// These entries in an actor's DID document define its Graffiti services.
// The endpoint in the document determines which service adapter to call.
export function extractStorageBucketFromDID(document: DIDDocument) {
  return document.service?.find(
    (service) =>
      service.id === "#graffitiStorageBucket" &&
      service.type === "GraffitiStorageBucket",
  );
}

export function extractPersonalInboxFromDID(document: DIDDocument) {
  return document.service?.find(
    (service) =>
      service.id === "#graffitiPersonalInbox" && service.type === "GraffitiInbox",
  );
}

function endpointOf(service: Service) {
  if (typeof service.serviceEndpoint === "string") return service.serviceEndpoint;
  throw new Error(`Service endpoint for ${service.id} is not a string`);
}

export function loginEndpoints(document: DIDDocument, actor: string) {
  if (!document.service)
    throw new Error(`No services found in actor document for ${actor}`);
  const bucket = extractStorageBucketFromDID(document);
  const personal = extractPersonalInboxFromDID(document);
  const shared = document.service.filter(
    (service) =>
      /^#graffitiSharedInbox_\d+$/.test(service.id) && service.type === "GraffitiInbox",
  );
  if (!bucket || !personal || !shared.length) {
    throw new Error(`Required services not found in actor document for ${actor}`);
  }
  return [
    { type: "bucket" as const, endpoint: endpointOf(bucket) },
    { type: "personal-inbox" as const, endpoint: endpointOf(personal) },
    ...shared.map((service) => ({
      type: "shared-inbox" as const,
      endpoint: endpointOf(service),
    })),
  ];
}
