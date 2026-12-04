import { base64url } from "jose";
import { decode } from "@ipld/dag-cbor";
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

export const OWNER_AUTHORIZATION_PREFIX = "ga1.";

export function ownerAuthorization(auth: string) {
  if (!auth.startsWith(OWNER_AUTHORIZATION_PREFIX)) throw new GraffitiErrorUnauthorized("Sign in again to authorize encrypted bucket storage");
  let parts: unknown;
  try {
    parts = decode(base64url.decode(auth.slice(OWNER_AUTHORIZATION_PREFIX.length)));
  } catch {
    throw new GraffitiErrorUnauthorized("Invalid bucket authorization");
  }
  if (!Array.isArray(parts) || parts.length !== 2 || typeof parts[0] !== "string" ||
    !(parts[1] instanceof Uint8Array) || parts[1].length !== 65) throw new GraffitiErrorUnauthorized("Invalid bucket authorization");
  return { bearer: parts[0], publicBytes: parts[1] as Uint8Array<ArrayBuffer> };
}

export function bearerToken(auth: string) {
  return auth.startsWith(OWNER_AUTHORIZATION_PREFIX) ? ownerAuthorization(auth).bearer : auth;
}

export class ServiceConflict extends Error {}

export async function fetchWithErrorHandling(input: RequestInfo | URL, init?: RequestInit) {
  const source = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (source) {
    const headers = new Headers(source);
    const token = /^Bearer +(.+)$/i.exec(headers.get("Authorization") ?? "")?.[1];
    if (token?.startsWith(OWNER_AUTHORIZATION_PREFIX)) {
      headers.set("Authorization", "Bearer " + bearerToken(token));
      init = { ...init, headers };
    }
  }
  const response = await fetch(input, init);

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
    } else if (response.status === 409) {
      throw new ServiceConflict(errorText);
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
