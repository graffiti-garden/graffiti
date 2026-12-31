import type { GraffitiObject, JSONSchema } from "@graffiti-garden/api";
import { publishedSchema } from "../../published";

export function chatNameSchema(channel: string, actor?: string) {
  return {
    properties: {
      value: {
        required: ["describes", "name", "published"],
        properties: {
          describes: { enum: [channel] },
          name: { type: "string" },
          published: publishedSchema,
        },
      },
      actor: actor ? { enum: [actor] } : {},
    },
  } as const satisfies JSONSchema;
}
export type ChatNameSchema = ReturnType<typeof chatNameSchema>;
export type ChatNameObject = GraffitiObject<ChatNameSchema>;

export function memberUpdateSchema(channel: string) {
  return {
    properties: {
      value: {
        required: ["activity", "target", "object", "published"],
        properties: {
          // Add/Remove the target to/from the object
          activity: { enum: ["Add", "Remove"] },
          target: { type: "string" }, // actor to add
          object: { enum: [channel] },
          published: publishedSchema,
        },
      },
    },
  } as const satisfies JSONSchema;
}
export type MemberUpdateSchema = ReturnType<typeof memberUpdateSchema>;
export type MemberUpdateObject = GraffitiObject<MemberUpdateSchema>;

export function messageSchema() {
  return {
    properties: {
      value: {
        required: ["content", "published"],
        properties: {
          content: { type: "string" },
          published: publishedSchema,
          to: {
            type: "array",
            items: { type: "string" },
          },
        },
      },
    },
  } as const satisfies JSONSchema;
}
export type MessageSchema = ReturnType<typeof messageSchema>;
export type MessageObject = GraffitiObject<MessageSchema>;
export type DisplayMessageObject = MessageObject & {
  deliveryStatus?: "sending" | "sent" | "failed";
};

export function chatObjectSchema(channel: string) {
  return {
    anyOf: [
      chatNameSchema(channel),
      memberUpdateSchema(channel),
      messageSchema(),
    ],
  } as const satisfies JSONSchema;
}
export type ChatObjectSchema = ReturnType<typeof chatObjectSchema>;
export type ChatObject = GraffitiObject<ChatObjectSchema>;

export function isChatNameObject(object: ChatObject): object is ChatNameObject {
  const { value } = object;
  return typeof value.name === "string" && typeof value.describes === "string";
}

export function isMemberUpdateObject(
  object: ChatObject,
): object is MemberUpdateObject {
  const { value } = object;
  return (
    (value.activity === "Add" || value.activity === "Remove") &&
    typeof value.target === "string" &&
    typeof value.object === "string"
  );
}

export function isMessageObject(object: ChatObject): object is MessageObject {
  return typeof object.value.content === "string";
}
