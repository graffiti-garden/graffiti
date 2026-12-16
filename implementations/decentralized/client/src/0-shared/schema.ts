import { GraffitiBytesJSONSchema, type JSONSchema } from "@graffiti-garden/api";

// A reference to another part of the input schema can break or change meaning
// when we remove that part. The Graffiti byte string schema stands on its own.
function selfContained(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  return Object.entries(value).every(([key, child]) =>
    key === "$ref"
      ? child === GraffitiBytesJSONSchema.$ref
      : !key.startsWith("$") && selfContained(child),
  );
}

const stable = new Set(["actor", "url", "value"]);

/**
 * Build an inbox filter that accepts every match of the original schema.
 * Only the three stable fields agree across the index and all reader views.
 * A field's own schema, including a nested value.channels, stays intact.
 *
 * A service can further limit which field schemas its index can evaluate.
 * An inexact filter is useful for finding candidates, never for accepting one.
 */
export function transformSchema(
  schema: JSONSchema,
  supports: (field: JSONSchema) => boolean = () => true,
): { schema: JSONSchema; exact: boolean } {
  if (typeof schema === "boolean") return { schema, exact: true };
  const {
    type,
    properties = {},
    required = [],
    allOf = [],
    anyOf = [],
    oneOf = [],
    not,
    ...other
  } = schema;

  const fields = Object.entries(properties).filter(
    ([name, field]) => stable.has(name) && selfContained(field) && supports(field),
  );
  const needed = required.filter((name) => stable.has(name));
  const transform = (child: JSONSchema) => transformSchema(child, supports);
  const all = allOf.map(transform);
  const any = anyOf.map(transform);
  const one = oneOf.map(transform);
  const negated = not === undefined ? undefined : transform(not);

  // Preserve exact schemas, including negation and exclusive alternatives.
  if (
    fields.length === Object.keys(properties).length &&
    needed.length === required.length &&
    Object.keys(other).every((key) => key === "title" || key === "description") &&
    [...all, ...any, ...one].every((part) => part.exact) &&
    (!negated || negated.exact)
  )
    return { schema, exact: true };

  const clauses: JSONSchema[] = [];
  for (const part of all) {
    if (!unrestricted(part.schema)) clauses.push(part.schema);
  }
  // A weaker negative condition can reject a true match. Drop it altogether.
  if (negated?.exact) clauses.push({ not: negated.schema });

  // Relaxed oneOf branches can overlap. At least one must still match.
  // A single unconstrained alternative makes the whole disjunction optional.
  for (const alternatives of [any, one]) {
    if (!alternatives.length || alternatives.some((part) => unrestricted(part.schema)))
      continue;
    clauses.push({ anyOf: alternatives.map((part) => part.schema) });
  }

  return {
    exact: false,
    schema: {
      ...(type !== undefined && { type }),
      ...(fields.length && { properties: Object.fromEntries(fields) }),
      ...(needed.length && { required: needed }),
      ...(clauses.length && { allOf: clauses }),
    },
  };
}

function unrestricted(schema: JSONSchema) {
  return schema === true || (schema !== false && Object.keys(schema).length === 0);
}
