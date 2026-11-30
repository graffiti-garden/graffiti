import { Hono } from "hono";
import type { Bindings } from "../../env";
import { verifySessionCookie } from "../auth/session";
import { personalInboxKey } from "../../../../client/src/1-services/personal-inbox-format";
import { randomBase64 } from "../auth/utils";
import { HTTPException } from "hono/http-exception";

const serviceInstances = new Hono<{ Bindings: Bindings }>();

function tableFromType(type: string) {
  return type === "bucket" ? "storage_buckets" : "inboxes";
}

function idNameFromType(type: string) {
  return type === "bucket" ? "bucket_id" : "inbox_id";
}

serviceInstances.post("/:type/create", async (c) => {
  const { accountId } = await verifySessionCookie(c);
  const type = c.req.param("type");
  const table = tableFromType(type);
  const idName = idNameFromType(type);

  let serviceId: string;
  if (type === "inbox") {
    try {
      const body = await c.req.json();
      const key = typeof body.serviceId === "string" && personalInboxKey(body.serviceId);
      if (!key) throw Error();
      // Web Crypto rejects invalid or off-curve P-256 coordinates.
      await crypto.subtle.importKey("jwk", key, { name: "ECDH", namedCurve: "P-256" }, false, []);
      serviceId = body.serviceId;
    } catch {
      throw new HTTPException(400, { message: "A valid public personal inbox identifier is required" });
    }
  } else {
    serviceId = randomBase64();
  }
  const createdAt = Date.now();

  try {
    await c.env.DB.prepare(
      `INSERT INTO ${table} (${idName}, account_id, created_at) VALUES (?, ?, ?)`,
    )
      .bind(serviceId, accountId, createdAt)
      .run();
  } catch (error: any) {
    if (String(error?.message || "").includes(`${table}.account_id`)) {
      const name = type === "bucket" ? "a storage bucket" : "an inbox";
      throw new HTTPException(409, {
        message: `This account already has ${name}. Log out to create another account.`,
      });
    }
    throw error;
  }

  return c.json({ serviceId, createdAt });
});

serviceInstances.delete("/:type/service/:service-id", async (c) => {
  const { accountId } = await verifySessionCookie(c);
  const type = c.req.param("type");
  const serviceId = c.req.param("service-id");
  const table = tableFromType(type);
  const idName = idNameFromType(type);

  if (type === "bucket") {
    const owned = await c.env.DB.prepare(
      "SELECT 1 FROM storage_buckets WHERE bucket_id = ? AND account_id = ?",
    )
      .bind(serviceId, accountId)
      .first();
    if (!owned) {
      throw new HTTPException(404, { message: "Instance not found" });
    }
    await c.env.BUCKETS.get(c.env.BUCKETS.idFromName(serviceId)).deleteBucket();
  }

  const result = await c.env.DB.prepare(
    `DELETE FROM ${table} WHERE ${idName} = ? AND account_id = ? RETURNING account_id`,
  )
    .bind(serviceId, accountId)
    .first();

  if (!result) {
    throw new HTTPException(404, { message: "Instance not found" });
  }

  return c.json({});
});

serviceInstances.get("/:type/list", async (c) => {
  const { accountId } = await verifySessionCookie(c);
  const type = c.req.param("type");
  const table = tableFromType(type);
  const idName = idNameFromType(type);

  const instances = await c.env.DB.prepare(
    `SELECT ${idName}, created_at FROM ${table} WHERE account_id = ?`,
  )
    .bind(accountId)
    .all<{ [idName]: string; created_at: number }>();

  return c.json(
    instances.results.map(({ [idName]: serviceId, name, created_at }) => ({
      serviceId,
      createdAt: created_at,
    })),
  );
});

export default serviceInstances;
