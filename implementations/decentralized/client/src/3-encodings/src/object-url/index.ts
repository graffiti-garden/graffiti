import type { ObjectUrlEncoder as API } from "../../index.js";

const GRAFFITI_OBJECT_URL_PREFIX = "graffiti:";

// Use ! and ~ for the common URI separators. Escape literal ! and ~ first.
function encodeObjectUrlComponent(value: string) {
  return encodeURIComponent(value)
    .replace(/!/g, "%21")
    .replace(/~/g, "%7E")
    .replace(/%3A/g, "!")
    .replace(/%2F/g, "~");
}

function decodeObjectUrlComponent(value: string) {
  const decoded = decodeURIComponent(value.replace(/!/g, ":").replace(/~/g, "/"));
  // Discovery and deletion both identify an object by its exact URL.
  if (encodeObjectUrlComponent(decoded) !== value)
    throw new Error("Noncanonical object URL");
  return decoded;
}

export class ObjectUrlEncoder implements API {
  encode(actor: string, contentAddress: string) {
    return `${GRAFFITI_OBJECT_URL_PREFIX}${encodeObjectUrlComponent(actor)}:${encodeObjectUrlComponent(contentAddress)}`;
  }

  decode(objectUrl: string) {
    if (!objectUrl.startsWith(GRAFFITI_OBJECT_URL_PREFIX)) {
      throw new Error("Invalid object URL");
    }

    const rest = objectUrl.slice(GRAFFITI_OBJECT_URL_PREFIX.length);
    const parts = rest.split(":");

    if (parts.length !== 2) {
      throw new Error("Invalid object URL format");
    }

    const [actor, contentAddress] = parts;

    return {
      actor: decodeObjectUrlComponent(actor),
      contentAddress: decodeObjectUrlComponent(contentAddress),
    };
  }
}
