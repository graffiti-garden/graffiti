import { HTTPException } from "hono/http-exception";
import { prepareHandleInsertFromReservation, reserveHandle } from "../handles/registration";

export async function beginRegistration(
  db: D1Database,
  localName: string,
  sessionId: number,
) {
  await reserveHandle(db, localName, sessionId);

  // A retry or password fallback can reuse the account allocated for the prompt.
  const pending = await db.prepare(
    "SELECT account_id FROM passkey_registration_challenges WHERE session_id = ?",
  ).bind(sessionId).first<{ account_id: number }>();
  const account = pending ?? await db.prepare(
    "INSERT INTO accounts (created_at) VALUES (?) RETURNING account_id",
  ).bind(Date.now()).first<{ account_id: number }>();
  if (!account) throw new HTTPException(500, { message: "Failed to create account." });
  return account.account_id;
}

export async function finishRegistration(
  db: D1Database,
  sessionId: number,
  accountId: number,
  credential: D1PreparedStatement,
  localName?: string,
) {
  try {
    await db.batch([
      prepareHandleInsertFromReservation(db, accountId, sessionId, localName),
      credential,
    ]);
  } catch (error) {
    const message = String(error);
    if (message.includes("UNIQUE constraint failed: handles.")) {
      throw new HTTPException(409, { message: "Handle already exists." });
    }
    if (message.includes("NOT NULL constraint failed: handles.identifier")) {
      throw new HTTPException(409, { message: "Handle reservation expired. Please start again." });
    }
    throw error;
  }
}
