import { GraffitiErrorUnauthorized } from "../../../index.js";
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

/**
 * Retry one transient failure while the caller still owns this write.
 * Bucket writes replace or delete one key. Cloudflare deduplicates identical
 * inbox messages. Reuse the exact bytes and deadline across both attempts.
 */
export async function writeWithRetry(
  url: string,
  request: {
    method: "PUT" | "DELETE";
    headers: HeadersInit;
    body?: Uint8Array<ArrayBuffer>;
  },
) {
  const signal = AbortSignal.timeout(30_000);
  const options = { ...request, signal };
  let response: Response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    if (!(error instanceof TypeError) || signal.aborted) throw error;
    return fetchWithErrorHandling(url, options);
  }
  if (
    [408, 502, 503, 504].includes(response.status) &&
    !response.headers.has("Retry-After") &&
    !signal.aborted
  ) {
    await response.body?.cancel().catch(() => {});
    return fetchWithErrorHandling(url, options);
  }
  return checkResponse(response);
}

export async function fetchWithErrorHandling(...args: Parameters<typeof fetch>) {
  return checkResponse(await fetch(...args));
}

async function checkResponse(response: Response) {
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
