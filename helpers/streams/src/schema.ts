import { GraffitiBytesJSONSchema, type GraffitiObject, type JSONSchema } from "@graffiti-garden/api";

const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
const catalogSchema = {
  type: "object",
  properties: { group: integer, payload: GraffitiBytesJSONSchema },
  required: ["group", "payload"],
} as const;

// Wire metadata is private to this package. Applications filter ordinary actor/value fields.
export const announcementSchema = {
  properties: { value: {
    properties: { liveStream: {
      type: "object",
      properties: {
        format: { const: "moq-hang/2" }, id: { type: "string" },
        audio: { type: "boolean" }, video: { type: "boolean" },
        expires: { type: "number" }, catalog: catalogSchema,
      },
      required: ["format", "id", "audio", "video", "expires", "catalog"],
    } },
    required: ["liveStream"],
  } },
} as const satisfies JSONSchema;
export type Announcement = GraffitiObject<typeof announcementSchema>;
export type Description = Announcement["value"]["liveStream"];
export type Catalog = Description["catalog"];

// Include the actor so even identical IDs chosen by different authors stay separate.
export const streamId = (object: Announcement) => JSON.stringify([object.actor, object.value.liveStream.id]);
export const trackNames = (description: Pick<Description, "audio" | "video">) => [
  "catalog.json", ...(description.audio ? ["audio"] : []), ...(description.video ? ["video"] : []),
];

export const frameSchema = (source: Announcement) => ({
  properties: {
    actor: { const: source.actor },
    value: {
      properties: { moq: {
        type: "object",
        properties: {
          stream: { const: source.value.liveStream.id },
          track: { enum: ["audio", "video"] },
          group: integer, frame: { type: "integer", minimum: 0, maximum: 1023 },
          timestamp: { type: "number", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          payload: GraffitiBytesJSONSchema, expires: { type: "number" },
        },
        required: ["stream", "track", "group", "frame", "timestamp", "payload", "expires"],
      } },
      required: ["moq"],
    },
  },
}) as const satisfies JSONSchema;
export type FrameObject = GraffitiObject<ReturnType<typeof frameSchema>>;
export type Frame = FrameObject["value"]["moq"];

export const sourceSchema = (source: Announcement) => ({
  allOf: [announcementSchema, { properties: {
    actor: { const: source.actor },
    value: { properties: { liveStream: { properties: { id: { const: source.value.liveStream.id } } } } },
  } }],
}) as const satisfies JSONSchema;
