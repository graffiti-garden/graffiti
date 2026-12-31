import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Bindings } from "../../env";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { randomBytes, encodeBase64, decodeBase64 } from "./utils";
import { LRUCache } from "lru-cache";

const CACHE_CAPACITY = 1000;
const INACTIVITY_TIMEOUT_MS = 1000 * 60 * 60 * 24 * 10; // 10 days
const ACTIVITY_CHECK_INTERVAL_MS = 1000 * 60 * 60; // 1 hour
const TEMP_COOKIE_NAME = "session";
const TEMP_ACCOUNT_ID = -1;
type SessionKind = "browser" | "oauth" | null;

const sessionCache = new LRUCache<
  string,
  { accountId: number; lastVerifiedAt: number; kind: SessionKind }
>({ max: CACHE_CAPACITY, ttl: INACTIVITY_TIMEOUT_MS });

export async function createSessionToken(
  context: Context<{ Bindings: Bindings }>,
  accountId: number,
  kind: "browser" | "oauth",
) {
  // Create a session for the corresponding account
  const secret = randomBytes();
  const secretHash = await hashSecret(secret);
  const createdAt = Date.now();

  // Store the session for verification
  const result = await context.env.DB.prepare(
    `INSERT INTO sessions (account_id, secret_hash, created_at, last_verified_at, kind) VALUES (?, ?, ?, ?, ?) RETURNING session_id`,
  )
    .bind(accountId, secretHash, createdAt, createdAt, kind)
    .first<{ session_id: number }>();
  const sessionId = result?.session_id;
  if (!sessionId) {
    throw new HTTPException(500, { message: "Failed to create session." });
  }

  const secretBase64 = encodeBase64(secret);

  // The caller sends this token as either a browser cookie or an OAuth token.
  const token = sessionId + "." + secretBase64;

  // Temporary registration sessions can end in the very same request.
  if (accountId !== TEMP_ACCOUNT_ID) {
    sessionCache.set(token, { accountId, lastVerifiedAt: createdAt, kind });
  }

  return { sessionId, token };
}

export async function verifySessionToken(
  context: Context<{ Bindings: Bindings }>,
  token: string,
  options?: {
    allowTemp?: boolean;
  },
) {
  let accountId: number;
  let lastVerifiedAt: number;
  let kind: SessionKind;
  const [sessionIdString, secretBase64] = token.split(".");
  const sessionId = Number(sessionIdString);

  // First, check if the token is in the cache
  const cached = sessionCache.get(token);
  if (cached) {
    accountId = cached.accountId;
    lastVerifiedAt = cached.lastVerifiedAt;
    kind = cached.kind;
  } else {
    let secret: Uint8Array;
    try {
      secret = decodeBase64(secretBase64);
    } catch {
      throw new HTTPException(401, { message: "Invalid session." });
    }
    const secretHash = await hashSecret(secret);

    const result = await context.env.DB.prepare(
      `SELECT account_id, last_verified_at, kind FROM sessions WHERE session_id = ? AND secret_hash = ?`,
    )
      .bind(sessionId, secretHash)
      .first<{ account_id: number; last_verified_at: number; kind: SessionKind }>();

    if (!result) {
      throw new HTTPException(401, { message: "Invalid session." });
    }
    lastVerifiedAt = result.last_verified_at;
    accountId = result.account_id;
    kind = result.kind;
  }

  const now = Date.now();

  if (now - lastVerifiedAt >= INACTIVITY_TIMEOUT_MS) {
    await context.env.DB.prepare(`DELETE FROM sessions WHERE session_id = ?`)
      .bind(sessionId)
      .run();

    // Remove from the cache
    sessionCache.delete(token);

    throw new HTTPException(401, { message: "Session expired." });
  }

  if (now - lastVerifiedAt >= ACTIVITY_CHECK_INTERVAL_MS) {
    const secretHash = await hashSecret(decodeBase64(secretBase64));
    const update = await context.env.DB.prepare(
      `UPDATE sessions SET last_verified_at = ? WHERE session_id = ? AND secret_hash = ?`,
    )
      .bind(now, sessionId, secretHash)
      .run();

    // Another Worker may have deleted this session while it was cached here.
    // Check during the update we already make each hour, without adding reads.
    if (!update.meta.changes) {
      sessionCache.delete(token);
      throw new HTTPException(401, { message: "Invalid session." });
    }

    lastVerifiedAt = now;
  }

  if (accountId === TEMP_ACCOUNT_ID) {
    if (!options?.allowTemp) {
      throw new HTTPException(401, { message: "Temporary account not allowed." });
    }
  } else if (!cached || cached.lastVerifiedAt !== lastVerifiedAt) {
    sessionCache.set(token, { accountId, lastVerifiedAt, kind });
  }

  return { accountId, sessionId, kind };
}

export async function deleteSessionToken(
  context: Context<{ Bindings: Bindings }>,
  token: string,
) {
  const { sessionId, accountId } = await verifySessionToken(context, token);
  await context.env.DB.prepare(`DELETE FROM sessions WHERE session_id = ?`)
    .bind(sessionId)
    .run();
  sessionCache.delete(token);
  return { sessionId, accountId };
}

function setTokenCookie(
  context: Context<{ Bindings: Bindings }>,
  name: string,
  token: string,
) {
  setCookie(context, name, token, {
    maxAge: INACTIVITY_TIMEOUT_MS / 1000,
    path: "/",
    sameSite: "lax",
    secure: true,
    httpOnly: true,
  });
}

export async function deleteTempSession(
  context: Context<{ Bindings: Bindings }>,
  sessionId: number,
) {
  // Also releases this session's handle reservation and challenges.
  await context.env.DB.prepare("DELETE FROM sessions WHERE session_id = ? AND account_id = ?")
    .bind(sessionId, TEMP_ACCOUNT_ID)
    .run();
}

export async function createSessionCookie(
  context: Context<{ Bindings: Bindings }>,
  accountId: number,
  tempSessionId?: number,
) {
  if (tempSessionId !== undefined) {
    await deleteTempSession(context, tempSessionId);
    deleteCookie(context, TEMP_COOKIE_NAME);
  }
  const { sessionId, token } = await createSessionToken(context, accountId, "browser");
  setTokenCookie(context, `account_${accountId}`, token);
  return sessionId;
}

export async function createTempSession(
  context: Context<{ Bindings: Bindings }>,
  { persist = true } = {},
) {
  const { sessionId, token } = await createSessionToken(context, TEMP_ACCOUNT_ID, "browser");
  if (persist) setTokenCookie(context, TEMP_COOKIE_NAME, token);
  return sessionId;
}

export async function getOrCreateTempSession(context: Context<{ Bindings: Bindings }>) {
  return (await getTempSessionId(context)) ?? createTempSession(context);
}

async function verifyCookieSession(
  context: Context<{ Bindings: Bindings }>,
  accountId: number,
) {
  const name =
    accountId === TEMP_ACCOUNT_ID ? TEMP_COOKIE_NAME : `account_${accountId}`;
  const token = getCookie(context, name);
  if (!token) {
    throw new HTTPException(401, { message: "Not logged in." });
  }

  let result: Awaited<ReturnType<typeof verifySessionToken>>;
  try {
    result = await verifySessionToken(context, token, {
      allowTemp: accountId === TEMP_ACCOUNT_ID,
    });
    if (result.accountId !== accountId || result.kind !== "browser") {
      throw new HTTPException(401, { message: "Wrong account session." });
    }
  } catch (error) {
    deleteCookie(context, name);
    throw error;
  }

  if (accountId !== TEMP_ACCOUNT_ID) setTokenCookie(context, name, token);

  return result;
}

export async function verifySessionCookie(
  context: Context<{ Bindings: Bindings }>,
  accountId = Number(context.req.header("X-Graffiti-Account")),
) {
  if (!Number.isSafeInteger(accountId) || accountId < 1) {
    throw new HTTPException(401, { message: "Not logged in." });
  }
  // The account ID selects a cookie; the token in that cookie proves ownership.
  return verifyCookieSession(context, accountId);
}

export async function verifyTempSessionCookie(
  context: Context<{ Bindings: Bindings }>,
) {
  // Registration and login use this cookie even when another account is signed in.
  return verifyCookieSession(context, TEMP_ACCOUNT_ID);
}

export async function getTempSessionId(context: Context<{ Bindings: Bindings }>) {
  try {
    return (await verifyTempSessionCookie(context)).sessionId;
  } catch (error) {
    if (!(error instanceof HTTPException && error.status === 401)) throw error;
  }
}

export async function listSessionAccounts(
  context: Context<{ Bindings: Bindings }>,
) {
  const ids: number[] = [];
  for (const name of Object.keys(getCookie(context))) {
    const match = /^account_([1-9][0-9]*)$/.exec(name);
    if (!match) continue;
    try {
      const accountId = Number(match[1]);
      await verifySessionCookie(context, accountId);
      ids.push(accountId);
    } catch (error) {
      if (!(error instanceof HTTPException && error.status === 401)) {
        throw error;
      }
    }
  }
  return ids;
}

export async function getHeaderToken(context: Context<{ Bindings: Bindings }>) {
  const bearerToken = context.req.header("Authorization");
  if (!bearerToken) {
    throw new HTTPException(401, { message: "Not logged in." });
  }
  const bearerPrefix = "Bearer ";
  if (!bearerToken.startsWith(bearerPrefix)) {
    throw new HTTPException(400, { message: "Invalid token format" });
  }
  return bearerToken.slice(bearerPrefix.length);
}

export async function verifySessionHeader(
  context: Context<{ Bindings: Bindings }>,
  options?: {
    allowTemp?: boolean;
  },
) {
  const token = await getHeaderToken(context);
  return await verifySessionToken(context, token, options);
}

export async function deleteSessionCookie(
  context: Context<{ Bindings: Bindings }>,
) {
  const { accountId } = await verifySessionCookie(context);
  const name = `account_${accountId}`;
  const result = await deleteSessionToken(context, getCookie(context, name)!);
  deleteCookie(context, name);
  return result;
}

async function hashSecret(secret: Uint8Array) {
  const secretHash = await crypto.subtle.digest(
    "SHA-256",
    new Uint8Array(secret),
  );
  return secretHash;
}
