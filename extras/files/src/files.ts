import {
  GraffitiBytesJSONSchema,
  type Graffiti,
  type GraffitiReadOptions,
  type GraffitiSession,
  type JSONSchema,
} from "@graffiti-garden/api";
import { isGraffitiByteString } from "@graffiti-garden/api/utilities";
import {
  GraffitiErrorNotAcceptable,
  GraffitiErrorTooLarge,
  isMediaAcceptable,
  type GraffitiFileAccept,
} from "./accept.js";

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

/** Store a file by URL, ready to reference from another post. */
export async function postFile(
  graffiti: Graffiti,
  { file, allowed }: GraffitiPostFile,
  session: GraffitiSession,
): Promise<string> {
  if (!isGraffitiByteString(file)) throw new TypeError("Expected a Blob or File");
  const { url } = await graffiti.post<typeof fileSchema>(
    { value: { file, type: file.type }, channels: [], allowed },
    session,
  );
  await graffiti.flush(url, session);
  return url;
}

/** Read a file by URL and check its MIME type and size. */
export async function getFile(
  graffiti: Graffiti,
  url: string,
  { types, maxBytes }: GraffitiFileAccept,
  options?: GraffitiReadOptions | GraffitiSession | null,
): Promise<GraffitiFile> {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new TypeError("maxBytes must be a non-negative integer");
  }
  const { value, actor, allowed } = await graffiti.get(url, fileSchema, options);
  if (maxBytes !== undefined && value.file.size > maxBytes) {
    throw new GraffitiErrorTooLarge("File size exceeds limit");
  }
  // Blob normalizes the type, so check the file the caller will actually receive.
  const file = value.file.slice(0, value.file.size, value.type);
  if (types && !isMediaAcceptable(file.type, types)) {
    throw new GraffitiErrorNotAcceptable(`Unacceptable media type, ${file.type}`);
  }
  return { file, actor, allowed };
}

export async function deleteFile(
  graffiti: Graffiti,
  url: string,
  session: GraffitiSession,
): Promise<void> {
  // A file URL is just an object URL. Check the shape before deleting it.
  await graffiti.get(url, fileSchema, { session });
  await graffiti.delete(url, session);
  await graffiti.flush(url, session);
}
