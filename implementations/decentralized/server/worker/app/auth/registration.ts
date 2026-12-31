import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Bindings } from "../../env";
import { createSessionCookie, getOrCreateTempSession } from "./session";
import { prepareHandleInsertFromReservation, reserveHandle } from "../handles/registration";

export async function beginRegistration(
  c: Context<{ Bindings: Bindings }>,
  localName: string,
) {
  const db = c.env.DB;
  const sessionId = await getOrCreateTempSession(c);
  await reserveHandle(db, localName, sessionId);

  // A retry or password fallback can reuse the account allocated for the prompt.
  const pending = await db.prepare(
    "SELECT account_id FROM passkey_registration_challenges WHERE session_id = ?",
  ).bind(sessionId).first<{ account_id: number }>();
  const account = pending ?? await db.prepare(
    "INSERT INTO accounts (created_at) VALUES (?) RETURNING account_id",
  ).bind(Date.now()).first<{ account_id: number }>();
  if (!account) throw new HTTPException(500, { message: "Failed to create account." });
  return { sessionId, accountId: account.account_id };
}

export async function finishRegistration(
  c: Context<{ Bindings: Bindings }>,
  sessionId: number,
  accountId: number,
  credential: D1PreparedStatement,
  localName?: string,
) {
  const db = c.env.DB;
  try {
    await db.batch([
      prepareHandleInsertFromReservation(db, accountId, sessionId, localName),
      credential,
    ]);
  } catch (error) {
    if (String(error).includes("NOT NULL constraint failed: handles.identifier")) {
      throw new HTTPException(409, { message: "Handle reservation expired. Please start again." });
    }
    throw error;
  }
  await createSessionCookie(c, accountId, sessionId);
}
