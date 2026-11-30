import { Binary, BSON } from "mongodb";

export class InboxError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireValue(condition) {
  if (!condition) throw new InboxError(400, "Invalid encrypted inbox request");
}

function record(value, fields) {
  requireValue(value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => fields.includes(key)));
}

function identifier(value) {
  requireValue(typeof value === "string" && /^[0-9a-f]{64}$/.test(value));
}

function bytes(value, maxSize) {
  requireValue(value instanceof Uint8Array && value.length > 0 && value.length <= maxSize);
}

export function keyId(value) {
  bytes(value, 2048);
  let key;
  try {
    key = BSON.deserialize(value);
  } catch {
    throw new InboxError(400, "Invalid wrapped BSON key");
  }
  record(key, ["_id", "keyMaterial", "masterKey", "creationDate", "updateDate", "status"]);
  record(key.masterKey, ["provider"]);
  requireValue(key.masterKey.provider === "local" && key.status === 0);
  requireValue(key.creationDate instanceof Date && key.updateDate instanceof Date);
  requireValue(key._id instanceof Binary && key._id.sub_type === Binary.SUBTYPE_UUID && key._id.length() === 16);
  requireValue(key.keyMaterial instanceof Binary && key.keyMaterial.sub_type === Binary.SUBTYPE_DEFAULT
    && key.keyMaterial.length() === 160);
  return key._id;
}

// The leading byte is libmongocrypt's FLE2 payload discriminator. The driver
// sends the remaining bytes unchanged as BSON encrypted binary (subtype 6).
function payload(value, kind) {
  bytes(value, 8 * 1024 * 1024);
  requireValue(value.length > 5 && value[0] === kind);
  return new Binary(value, Binary.SUBTYPE_ENCRYPTED);
}

function readFilter(input, budget, depth = 0) {
  requireValue(++budget.nodes <= 512 && depth <= 32);
  if (typeof input === "boolean") return input;
  record(input, ["eq", "range", "and", "or", "not"]);
  requireValue(Object.keys(input).length === 1);
  if (Object.hasOwn(input, "eq")) return { row: { term: payload(input.eq, 12) } };
  if (Object.hasOwn(input, "range")) {
    const range = input.range;
    record(range, ["term", "op", "value"]);
    requireValue(["$lt", "$lte", "$gt", "$gte"].includes(range.op));
    return { row: { term: payload(range.term, 12), n: { [range.op]: payload(range.value, 13) } } };
  }
  if (Object.hasOwn(input, "not")) return { not: readFilter(input.not, budget, depth + 1) };
  const op = Object.hasOwn(input, "and") ? "and" : "or";
  requireValue(Array.isArray(input[op]));
  return { [op]: input[op].map((child) => readFilter(child, budget, depth + 1)) };
}

export function readRequest(operation, body) {
  if (operation === "pin" || operation === "unpin") {
    record(body, ["ids"]);
    requireValue(Array.isArray(body.ids) && body.ids.length > 0 && body.ids.length <= 100);
    body.ids.forEach(identifier);
    return { ids: [...new Set(body.ids)] };
  }
  requireValue(body != null);
  identifier(body.scope);
  switch (operation) {
    case "keys": {
      record(body, ["scope", "keys"]);
      if (body.keys !== undefined) {
        requireValue(Array.isArray(body.keys) && body.keys.length === 2);
        const [term, number] = body.keys.map(keyId);
        requireValue(!Buffer.from(term.value()).equals(number.value()));
      }
      return body;
    }
    case "send": {
      record(body, ["scope", "id", "envelope", "rows"]);
      identifier(body.id);
      bytes(body.envelope, 64 * 1024);
      requireValue(Array.isArray(body.rows) && body.rows.length <= 4096);
      const rows = body.rows.map((row) => {
        record(row, ["term", "n"]);
        const parsed = { term: payload(row.term, 11) };
        if (row.n !== undefined) parsed.n = payload(row.n, 11);
        return parsed;
      });
      return { scope: body.scope, id: body.id, envelope: new Binary(body.envelope), rows };
    }
    case "query": {
      record(body, ["scope", "after", "filter", "limit"]);
      const limit = body.limit ?? 50;
      requireValue(Number.isSafeInteger(body.after) && body.after >= 0);
      requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 100);
      return { scope: body.scope, after: body.after, limit, filter: readFilter(body.filter, { nodes: 0 }) };
    }
    default:
      throw new InboxError(404, "Unknown encrypted inbox operation");
  }
}
