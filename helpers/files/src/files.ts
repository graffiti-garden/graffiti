import {
  GraffitiBytesJSONSchema,
  type Graffiti,
  type GraffitiReadOptions,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import { isGraffitiByteString } from "@graffiti-garden/api/utilities";
import { GraffitiErrorNotAcceptable, isMediaAcceptable } from "./accept.js";

export interface GraffitiPostFile {
  file: Blob;
  allowed?: string[] | null;
}

export interface GraffitiFile extends GraffitiPostFile {
  actor: string;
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

function fileObject({ file, allowed }: GraffitiPostFile) {
  if (!isGraffitiByteString(file)) throw new TypeError("Expected a Blob or File");
  return { value: { file, type: file.type }, channels: [], allowed };
}

/** Post a file as an ordinary Graffiti object and return its URL. */
export async function postFile(
  graffiti: Graffiti,
  input: GraffitiPostFile,
  session: GraffitiSession,
): Promise<string> {
  const { url } = await graffiti.post<typeof fileSchema>(fileObject(input), session);
  return url;
}

/**
 * Return an upper bound on the size in bytes of the object postFile would post.
 * Pass the posting session for a tighter bound, as with graffiti.sizeOf.
 */
export async function sizeOfFile(
  graffiti: Graffiti,
  input: GraffitiPostFile,
  session?: GraffitiSession,
): Promise<number> {
  return graffiti.sizeOf(fileObject(input), session);
}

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
