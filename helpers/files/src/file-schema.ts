import { GraffitiBytesJSONSchema, type JSONSchema } from "@graffiti-garden/api";

/** Ignore parameters for matching and display, but keep them on the stored type. */
export function mimeType(type: string) {
  const name = type.split(";", 1)[0].trim().toLowerCase();
  return /^[^/\s,]+\/[^/\s,]+$/.test(name) ? name : "";
}

function mimePartPattern(part: string) {
  if (part === "*") return "[^/\\s,;]+";

  // Match punctuation literally (e.g. the + in image/svg+xml).
  // JSON Schema patterns have no flag for case-insensitive matching.
  return part
    .replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")
    .replace(/[a-z]/g, c => `[${c}${c.toUpperCase()}]`);
}

function mimeTypeSchema(types: readonly string[]): { type: "string"; pattern?: string } | false {
  if (!types.length) return { type: "string" };

  const patterns = types.map(mimeType).filter(Boolean).map(type =>
    type.split("/").map(mimePartPattern).join("/")
  );
  // A list of invalid types mustn't accept every file like an empty list.
  if (!patterns.length) return false;

  // Blob discards types containing anything outside printable ASCII.
  // Match the full type up to the first parameter or the end of the string.
  return {
    type: "string",
    pattern: `^(?=[ -~]*$) *(?:${patterns.join("|")}) *(?:;|$)`,
  };
}

/**
 * Match Graffiti objects containing file bytes and their MIME type.
 * Accept types such as "image/png" or "image/*". Omit the list or pass []
 * to match any file, including one without a MIME type.
 */
export function fileSchema(types: readonly string[] = []) {
  return {
    type: "object",
    properties: {
      value: {
        type: "object",
        properties: { file: GraffitiBytesJSONSchema, type: mimeTypeSchema(types) },
        required: ["file", "type"],
      },
    },
    required: ["value"],
  } as const satisfies JSONSchema;
}
