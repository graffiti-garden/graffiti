import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  GraffitiErrorTooLarge,
} from "@graffiti-garden/api";

const SERVICE_ENDPOINT_PREFIX_HTTPS = "https://";
export function verifyHTTPSEndpoint(endpoint: string): void {
  if (!endpoint.startsWith(SERVICE_ENDPOINT_PREFIX_HTTPS)) {
    throw new Error("Unrecognized storage bucket endpoint type");
  }
}

export async function getAuthorizationEndpoint(
  serviceEndpoint: string,
): Promise<string> {
  verifyHTTPSEndpoint(serviceEndpoint);
  const authUrl = `${serviceEndpoint}/auth`;

  const response = await fetch(authUrl);
  if (!response.ok) {
    throw new Error("Failed to get storage bucket authorization endpoint");
  }
  return await response.text();
}

export class GraffitiErrorUnauthorized extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "GraffitiErrorUnauthorized";
    Object.setPrototypeOf(this, GraffitiErrorUnauthorized.prototype);
  }
}

export async function fetchWithErrorHandling(
  ...args: Parameters<typeof fetch>
) {
  const response = await fetch(...args);

  if (!response.ok) {
    let errorText: string;
    try {
      errorText = await response.text();
    } catch {
      errorText = response.statusText;
    }

    if (response.status === 401) {
      throw new GraffitiErrorUnauthorized(errorText);
    } else if (response.status === 403) {
      throw new GraffitiErrorForbidden(errorText);
    } else if (response.status === 404) {
      throw new GraffitiErrorNotFound(errorText);
    } else if (response.status === 410) {
      throw new GraffitiErrorCursorExpired(errorText);
    } else if (response.status === 413) {
      throw new GraffitiErrorTooLarge(errorText);
    } else {
      throw new Error(errorText);
    }
  }

  return response;
}

export async function readResponseBytes(response: Response, maxBytes?: number): Promise<Uint8Array> {
  // Stream the body so that we can enforce maxBytes and halt the stream
  // if a malicious server gives us more than we are asking for.
  // The stream is only internal: callers just get one byte array
  // once the full read completes.
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Missing response body");
  }

  // Allocate an array to store the chunks and count the
  // total number of bytes
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) break;
      if (!value || value.length === 0) continue;

      total += value.length;
      if (maxBytes !== undefined && total > maxBytes) {
        const error = new GraffitiErrorTooLarge("Value exceeds maximum byte limit");
        // Start cancellation without delaying or replacing the size error.
        void reader.cancel(error).catch(() => {});
        throw error;
      }

      // Copy because some implementations reuse the underlying buffer
      chunks.push(value.slice());
    }
  } finally {
    reader.releaseLock();
  }

  // Concatenate chunks into one Uint8Array
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}
