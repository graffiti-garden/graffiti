import type { GraffitiObject } from "@graffiti-garden/api";
import type { fileSchema } from "./file-schema.js";

type FileObject = GraffitiObject<ReturnType<typeof fileSchema>>;

const urls = new WeakMap<Blob, Map<string, string>>();
const release = new FinalizationRegistry<string>(url => URL.revokeObjectURL(url));

/**
 * Return a browser URL for a Graffiti file, or undefined if the object
 * is null or undefined. The same Blob and MIME type share a URL.
 *
 * Keep the object or its original Blob for as long as you use the URL.
 * Once the Blob is garbage collected, the helper can revoke the URL.
 */
export function fileObjectUrl(object: FileObject): string;
export function fileObjectUrl(object: FileObject | null | undefined): string | undefined;
export function fileObjectUrl(object: FileObject | null | undefined) {
  if (!object) return;

  const { file, type } = object.value;
  const byType = urls.get(file) ?? new Map<string, string>();
  const cached = byType.get(type);
  if (cached) return cached;

  // Graffiti stores only the bytes of a Blob. Restore the MIME type on
  // a separate Blob so the URL itself doesn't keep the original alive.
  const url = URL.createObjectURL(file.slice(0, file.size, type));
  byType.set(type, url);
  urls.set(file, byType);
  release.register(file, url);
  return url;
}
