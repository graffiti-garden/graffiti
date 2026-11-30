import type { JSONSchema } from "@graffiti-garden/api";
import type { RangeOp } from "./explicit";

export type Filter<T, V> = boolean | { eq: T } | { range: { term: T; op: RangeOp; value: V } }
  | { and: Filter<T, V>[] } | { or: Filter<T, V>[] } | { not: Filter<T, V> };
export type ClearFilter = Filter<string, number>;
export type EncryptedFilter = Filter<Uint8Array, Uint8Array>;
export type Fact = { term: string; n?: number };

// JSON tuples distinguish keys containing dots, separators or zero bytes.
const term = (path: string[], kind: string, value?: unknown) => JSON.stringify([path, kind, value]);
export const unindexed = JSON.stringify(["unindexed-v1"]);
const scalar = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** One BSON equality value per searchable fact. Object/array contents with no
 * supported predicate stay in the authenticated message. An oversized index has
 * one explicit catch-all term so applying a filter never loses a valid result. */
export function factsFor(object: object): Fact[] {
  const facts: Fact[] = [];
  const stack: [string[], unknown][] = [[[], object]];
  while (stack.length) {
    const [path, value] = stack.pop()!;
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    facts.push({ term: term(path, "exists") }, { term: term(path, "type", type) });
    if (scalar(value)) facts.push({ term: term(path, "const", value) });
    if (typeof value === "number") {
      facts.push({ term: term(path, "numeric"), n: value });
      if (Number.isInteger(value)) facts.push({ term: term(path, "type", "integer") });
    }
    if (facts.length > 4096) return [{ term: unindexed }];
    if (record(value)) for (const [key, child] of Object.entries(value)) {
      const next = [...path, key];
      stack.push([next, child]);
    }
  }
  return facts;
}

function join(op: "and" | "or", filters: ClearFilter[]): ClearFilter {
  const identity = op === "and";
  if (filters.includes(!identity)) return !identity;
  const terms = filters.filter(f => f !== identity);
  if (!terms.length) return identity;
  if (terms.length === 1) return terms[0];
  return op === "and" ? { and: terms } : { or: terms };
}

/** Compile a necessary condition. Unsupported schema keywords can widen the
 * candidate set; the normal JSON Schema validator runs on the decrypted result. */
export function planFilter(schema: JSONSchema): ClearFilter {
  let nodes = 0;
  const visit = (schema: unknown, path: string[]): ClearFilter => {
    if (++nodes > 256 || path.length > 32) return true;
    if (typeof schema === "boolean") return schema;
    if (!record(schema)) return true;
    const filters: ClearFilter[] = [];
    const type = (t: string) => ({ eq: term(path, "type", t) });
    const exact = (v: unknown): ClearFilter => scalar(v) ? { eq: term(path, "const", v) } : true;
    const alwaysObject = path.length === 0;
    const guaranteedObject = alwaysObject || (schema.type === "object" && !schema.nullable);
    const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === "string" ? [schema.type] : [];
    if (types.length && !(alwaysObject && types.includes("object"))) {
      const accepted = types.map(t => typeof t === "string" ? type(t) : true);
      if (schema.nullable) accepted.push(type("null"));
      filters.push(join("or", accepted));
    }
    if (Object.hasOwn(schema, "const")) filters.push(exact(schema.const));
    if (Array.isArray(schema.enum)) filters.push(join("or", schema.enum.map(exact)));
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    for (const key of required) {
      if (typeof key !== "string" || Object.hasOwn(Object.prototype, key)) continue;
      const exists = { eq: term([...path, key], "exists") };
      filters.push(guaranteedObject ? exists : join("or", [{ not: type("object") }, exists]));
    }
    if (record(schema.properties)) for (const [key, child] of Object.entries(schema.properties)) {
      if (Object.hasOwn(Object.prototype, key)) continue;
      const next = [...path, key];
      const sub = visit(child, next);
      filters.push(guaranteedObject && required.has(key) ? sub
        : join("or", [{ not: { eq: term(next, "exists") } }, sub]));
    }
    const numericOps = { minimum: "$gte", exclusiveMinimum: "$gt", maximum: "$lte", exclusiveMaximum: "$lt" } as const;
    for (const [keyword, op] of Object.entries(numericOps)) {
      const value = schema[keyword];
      if (typeof value !== "number") continue;
      const range = { range: { term: term(path, "numeric"), op, value } };
      filters.push(!schema.nullable && (schema.type === "number" || schema.type === "integer")
        ? range : join("or", [{ not: type("number") }, range]));
    }
    for (const op of ["allOf", "anyOf", "oneOf"] as const) {
      const children = schema[op];
      if (Array.isArray(children)) filters.push(join(op === "allOf" ? "and" : "or", children.map(s => visit(s, path))));
    }
    return join("and", filters);
  };
  const filter = visit(schema, []);
  if (typeof filter === "boolean") return filter;
  return join("or", [{ eq: unindexed }, filter]);
}
