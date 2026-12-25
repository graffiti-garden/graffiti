import { GraffitiBytesJSONSchema, type GraffitiObject, type JSONSchema } from "@graffiti-garden/api";

export const format = "moq-hang/3";
export const streamId = (actor: string, id: string) => JSON.stringify([actor, id]);

const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const header = {
  type: "object",
  properties: {
    version: integer, catalog: GraffitiBytesJSONSchema,
    audio: { type: "boolean" }, video: { type: "boolean" },
  },
  required: ["version", "catalog", "audio", "video"],
} as const;
const packet = {
  properties: { value: {
    properties: { moq: {
      type: "object",
      properties: {
        format: { const: format }, stream: { type: "string", minLength: 1, maxLength: 64 },
        track: { enum: ["audio", "video"] }, group: integer, frame: { ...integer, maximum: 1023 },
        timestamp: integer, payload: GraffitiBytesJSONSchema, header,
      },
      required: ["format", "stream", "track", "group", "frame", "timestamp", "payload"],
    } },
    required: ["moq"],
  } },
} as const satisfies JSONSchema;

// Only join points carry application metadata. Other frames can feed an
// already matched player, but can never create one.
export function frameSchema(match: JSONSchema) {
  // Keep local $refs relative to the application schema when nesting it.
  const scoped: JSONSchema = typeof match === "boolean" ? match : { $id: "urn:graffiti:stream-query", ...match };
  return {
    ...packet,
    if: { properties: { value: { properties: { moq: { required: ["header"] } } } } },
    then: scoped,
  } as const satisfies JSONSchema;
}

export type FrameObject = GraffitiObject<typeof packet>;
export type Frame = FrameObject["value"]["moq"];
export type Header = NonNullable<Frame["header"]>;
