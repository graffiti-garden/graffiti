import { GraffitiBytesJSONSchema, type JSONSchema } from "@graffiti-garden/api";
import { PARTIAL_INDEX_FLAG } from "./compact.js";
import { transformSchema } from "../../../../0-shared/schema.js";

/** A missing field in a partial index might still be in the object. */
export function indexSchema(schema: JSONSchema): JSONSchema {
  const { schema: full } = transformSchema(schema, supportsField);
  if (typeof full === "boolean") return full;
  const { value, ...other } = full.properties ?? {};
  if (value === undefined && !full.anyOf && !full.allOf && !full.oneOf && !full.not)
    return full;

  // "properties" only tests fields that are present. We can use each
  // field's entire schema, but can't require that the field be there.
  // If the app uses the marker name too, we may return extra candidates.
  const partial = {
    ...other,
    value: {
      required: [PARTIAL_INDEX_FLAG],
      properties: typeof value === "object" ? value.properties ?? {} : {},
    },
  };
  return { anyOf: [full, { properties: partial }] };
}

// The worker and the Graffiti client use different JSON Schema validators.
// For example, the worker can enforce minContains when the client ignores it.
// Send only field schemas both understand. The reader checks the rest.
function supportsField(schema: JSONSchema, nested = false): boolean {
  if (typeof schema === "boolean") return true;
  return Object.entries(schema).every(([key, value]) => {
    switch (key) {
      case "type":
      case "required":
      case "minimum":
      case "maximum":
      case "exclusiveMinimum":
      case "exclusiveMaximum":
      case "minLength":
      case "maxLength":
      case "pattern":
      case "minProperties":
      case "maxProperties":
      case "minItems":
      case "maxItems":
      case "title":
      case "description":
        return true;
      case "const":
        return scalar(value);
      case "enum":
        return Array.isArray(value) && value.every(scalar);
      case "properties":
        // The index's value is a record, but a field inside it can be a Blob.
        // The worker can mistake inherited methods like Blob.text for data
        // and fail the entire query. Check these names only on the client.
        return Object.entries(schema.properties ?? {}).every(
          ([name, field]) =>
            !(name in (nested ? Blob.prototype : Object.prototype)) &&
            supportsField(field, true),
        );
      // A Blob has inherited methods which the worker tries to validate as
      // additional properties. Leave this constraint to the client.
      case "additionalProperties":
        return false;
      case "items":
      case "not":
      case "contains":
        return (
          value !== null &&
          !Array.isArray(value) &&
          (typeof value === "boolean" || typeof value === "object") &&
          supportsField(value, nested || key !== "not")
        );
      case "allOf":
      case "anyOf":
      case "oneOf":
        return Array.isArray(value) && value.every((part) => supportsField(part, nested));
      case "$ref":
        return value === GraffitiBytesJSONSchema.$ref;
      default:
        return false;
    }
  });
}

function scalar(value: unknown) {
  return value === null || typeof value !== "object";
}
