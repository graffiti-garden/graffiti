import { scrypt, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { validator } from "hono/validator";
import { getOrigin, type Bindings } from "../../env";
import { localNameToHandle } from "../../../shared/did-schemas";
import { beginRegistration, finishRegistration } from "./registration";
import {
  createSessionCookie,
  createTempSession,
  deleteTempSession,
  getTempSessionId,
} from "./session";
import { decodeBase64, encodeBase64, randomBase64 } from "./utils";

const router = new Hono<{ Bindings: Bindings }>();

// OWASP's 16 MiB scrypt parameters, to fit the Worker's memory limit.
const params = { N: 16384, r: 8, p: 5 };
const algorithm = `scrypt:${params.N}:${params.r}:${params.p}`;

function derive(password: string, salt: string) {
  return new Promise<Uint8Array>((resolve, reject) => {
    scrypt(password, salt, 32, params, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

const signupLimit = 8 * 1024;
router.use("/register", bodyLimit({ maxSize: signupLimit }));
// Leave room for the provider's domain when logging in with the full handle.
router.use("/login", bodyLimit({ maxSize: signupLimit + 1024 }));
router.use("*", async (c, next) => {
  if (c.req.header("Origin") !== new URL(c.req.url).origin) {
    return c.text("Invalid origin.", 403);
  }
  const key = "ip:" + c.req.header("CF-Connecting-IP");
  if (!(await c.env.PASSWORD_LIMITER.limit({ key })).success) {
    return c.text("Too many attempts. Please try again later.", 429);
  }
  await next();
});

const credentials = validator("json", (body, c) => {
  if (typeof body?.password !== "string" || !body.password) {
    return c.text("Password is required.", 400);
  }
  return { localName: body.localName, handle: body.handle, password: body.password.normalize() };
});

router.post("/register", credentials, async (c) => {
  const { localName, password } = c.req.valid("json");
  if (typeof localName !== "string") return c.text("Handle is invalid.", 400);
  if ([...password].length < 15) {
    return c.text("Choose a password with at least 15 characters.", 400);
  }
  const common = [
    "passwordpassword", "123456789012345", "1234567890123456", "123456789123456789",
    "qwertyuiopasdfghjkl", "iloveyouiloveyou", "graffitigraffiti", localName,
    localNameToHandle(localName, new URL(getOrigin(c)).host),
  ];
  if (common.includes(password.toLowerCase()) || new Set(password).size === 1) {
    return c.text("This password is too easy to guess. Choose another password.", 400);
  }

  // A password-only signup needs a reservation only for this request.
  // Keep an existing passkey session available for retries on failure.
  const pending = await getTempSessionId(c);
  const sessionId = pending ?? await createTempSession(c, { persist: false });
  try {
    const accountId = await beginRegistration(c.env.DB, localName, sessionId);
    const salt = randomBase64(16);
    const hash = encodeBase64(await derive(password, salt));
    const setPassword = c.env.DB.prepare(
      "UPDATE accounts SET password_hash = ? WHERE account_id = ?",
    ).bind(`${algorithm}$${salt}$${hash}`, accountId);
    await finishRegistration(c.env.DB, sessionId, accountId, setPassword, localName);
    await createSessionCookie(c, accountId, pending);
    return c.json({ accountId });
  } finally {
    if (pending === undefined) await deleteTempSession(c, sessionId);
  }
});

// Accept a local name or the current handle, including custom domains.
function handleIdentifier(input: string, host: string) {
  // Only the domain is case-insensitive. Keep the path and escaped port intact.
  const handle = input.trim().replace(/^@/, "")
    .replace(/^[^:%]+/, (domain) => domain.toLowerCase());
  const name = host.startsWith("localhost:")
    ? handle.slice(handle.lastIndexOf(":") + 1)
    : handle.split(".")[0];
  if (
    /^[a-z0-9_-]+$/i.test(name) &&
    (handle === name || handle === localNameToHandle(name, host))
  ) {
    return name.toLowerCase();
  }
  return "did:web:" + handle;
}

router.post("/login", credentials, async (c) => {
  const { handle, password } = c.req.valid("json");
  if (typeof handle !== "string" || !handle.trim()) {
    return c.text("Handle is required.", 400);
  }

  const identifier = handleIdentifier(handle, new URL(getOrigin(c)).host);
  if (!(await c.env.PASSWORD_LIMITER.limit({ key: "handle:" + identifier })).success) {
    return c.text("Too many attempts. Please try again later.", 429);
  }
  const account = await c.env.DB.prepare(
    `SELECT account_id, password_hash FROM handles JOIN accounts USING (account_id)
     WHERE identifier = ?`,
  ).bind(identifier).first<{ account_id: number; password_hash: string | null }>();

  // Do the same expensive work even if the handle or password doesn't exist.
  const [method, salt, expected] = account?.password_hash?.split("$") ?? [];
  const key = await derive(password, salt ?? randomBase64(16));
  if (!account || method !== algorithm || !timingSafeEqual(key, decodeBase64(expected))) {
    return c.text("Incorrect handle or password.", 401);
  }

  // A saved password or form submission can follow a pending passkey request.
  await createSessionCookie(c, account.account_id, await getTempSessionId(c));
  return c.json({ accountId: account.account_id });
});

export default router;
