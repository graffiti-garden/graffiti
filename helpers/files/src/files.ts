import {
  GraffitiBytesJSONSchema,
  type Graffiti,
  type GraffitiReadOptions,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import { GraffitiErrorNotAcceptable, isMediaAcceptable } from "./accept.js";

export interface GraffitiFile {
  file: Blob;
  actor: string;
  allowed?: string[] | null;
}

// Graffiti byte strings preserve only the bytes. Keep the MIME type alongside them.
const fileSchema = {
  properties: {
    value: {
      properties: { file: GraffitiBytesJSONSchema, type: { type: "string" } },
      required: ["file", "type"],
    },
  },
} as const satisfies JSONSchema;

/** Read a file by URL and check its MIME type. */
export async function getFile(
  graffiti: Graffiti,
  url: string,
  /** MIME types such as "image/png" or "image/*". Omit or pass [] to accept any file. */
  types?: readonly string[],
  options?: GraffitiReadOptions | GraffitiSession | null,
): Promise<GraffitiFile> {
  const { value, actor, allowed } = await graffiti.get(url, fileSchema, options);
  // Blob normalizes the type, so check the file the caller will actually receive.
  const file = value.file.slice(0, value.file.size, value.type);
  if (!isMediaAcceptable(file.type, types)) {
    throw new GraffitiErrorNotAcceptable(`Unacceptable media type, ${file.type}`);
  }
  return { file, actor, allowed };
}
