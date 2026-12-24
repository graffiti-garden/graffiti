export interface GraffitiFileAccept {
  /** MIME types such as "image/png" or "image/*". Omit to accept any type. */
  types?: string[];
}

export class GraffitiErrorNotAcceptable extends Error {
  name = "GraffitiErrorNotAcceptable";
}

/** Ignore parameters for matching and display, but keep them on the returned Blob. */
export function mimeType(type: string) {
  const name = type.split(";", 1)[0].trim().toLowerCase();
  // Require one type/subtype pair, even when matching a wildcard.
  return /^[^/\s,]+\/[^/\s,]+$/.test(name) ? name : "";
}

export function isMediaAcceptable(type: string, types: string[]): boolean {
  const [group, subtype] = mimeType(type).split("/");
  if (!group) return false;
  return types.some(pattern => {
    const [acceptedGroup, acceptedSubtype] = mimeType(pattern).split("/");
    return (acceptedGroup === "*" || acceptedGroup === group) &&
      (acceptedSubtype === "*" || acceptedSubtype === subtype);
  });
}
