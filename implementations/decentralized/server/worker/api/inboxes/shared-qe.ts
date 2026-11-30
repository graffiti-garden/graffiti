import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { verifySessionHeader } from "../../app/auth/session";
import type { Bindings } from "../../env";

export const encryptedSharedInbox = new Hono<{ Bindings: Bindings }>();

encryptedSharedInbox.post("/:operation", bodyLimit({ maxSize: 8 * 1024 * 1024 }), async (c) => {
  const operation = c.req.param("operation");
  if (!["keys", "send", "query", "pin", "unpin"].includes(operation)) {
    throw new HTTPException(404);
  }
  if (c.req.header("content-type") !== "application/cbor") {
    throw new HTTPException(415);
  }
  const { SHARED_INBOX_QE_URL, SHARED_INBOX_QE_TOKEN } = c.env;
  if (!SHARED_INBOX_QE_URL || !SHARED_INBOX_QE_TOKEN) {
    throw new HTTPException(503, { message: "Encrypted shared inbox is unavailable" });
  }
  const target = new URL(SHARED_INBOX_QE_URL);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  if (target.protocol !== "https:" && !(loopback && target.protocol === "http:")) {
    throw new HTTPException(503);
  }
  target.pathname = target.pathname.replace(/\/$/, "") + "/" + operation;
  const headers = new Headers({
    authorization: "Bearer " + SHARED_INBOX_QE_TOKEN,
    "content-type": "application/cbor",
  });
  if (operation === "pin" || operation === "unpin") {
    const { accountId } = await verifySessionHeader(c);
    headers.set("x-graffiti-account", String(accountId));
  }
  const result = await fetch(target, {
    method: "POST", headers, body: c.req.raw.body, redirect: "manual",
  });
  if (result.status >= 300 && result.status < 400) {
    await result.body?.cancel();
    throw new HTTPException(502, { message: "Invalid encrypted inbox upstream redirect" });
  }
  return new Response(result.body, {
    status: result.status,
    headers: {
      "content-type": result.headers.get("content-type") ?? "application/cbor",
      "cache-control": "no-store",
    },
  });
});
