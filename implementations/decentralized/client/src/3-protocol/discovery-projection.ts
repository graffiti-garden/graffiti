import { type GraffitiObjectBase, type JSONSchema, maskGraffitiObject } from "@graffiti-garden/api";

/** Preserve the complete author copy and expose only selected channels to other readers. */
export function projectChannels(object: GraffitiObjectBase, channels: string[], reader?: string | null) {
  if (reader === object.actor && object.channels.length) return object;
  return maskGraffitiObject({ ...object, channels }, channels, reader);
}

function needsVisibleProjection(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  return Object.entries(schema).some(([keyword, value]) => {
    if (keyword === "properties") return !!value && typeof value === "object" && ("channels" in value || "allowed" in value);
    if (["allOf", "anyOf", "oneOf"].includes(keyword)) return Array.isArray(value) && value.some(needsVisibleProjection);
    if (["not", "if", "then", "else"].includes(keyword)) return needsVisibleProjection(value);
    return !["type", "required", "minProperties", "maxProperties", "$schema", "$comment", "title", "description", "default", "examples"].includes(keyword);
  });
}

export function discoveryCandidateSchema(schema: JSONSchema): JSONSchema {
  if (typeof schema === "boolean" || !needsVisibleProjection(schema)) return schema;
  // A reference may depend on its location in the original schema document.
  if (/"\$(?:ref|dynamicRef|recursiveRef)"/.test(JSON.stringify(schema))) return true;
  if (!schema.properties) return true;
  const properties = Object.fromEntries(Object.entries(schema.properties)
    .filter(([key]) => key === "value" || key === "actor" || key === "url"));
  return { properties };
}
