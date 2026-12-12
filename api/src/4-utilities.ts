import type {
  GraffitiObject,
  GraffitiObjectBase,
  GraffitiObjectUrl,
  GraffitiPostObject,
  GraffitiSession,
  GraffitiReadOptions,
} from "./2-types.js";
import { GraffitiBytesJSONSchema } from "./2-types.js";
import { GraffitiErrorInvalidSchema, GraffitiErrorNotFound } from "./3-errors.js";
import type { JSONSchema } from "json-schema-to-ts";
import type Ajv from "ajv";

/**
 * Convert legacy positional sessions into read options.
 * I.e. session -> { session }
 */
export function normalizeGraffitiReadOptions<
  Options extends { session?: unknown } = GraffitiReadOptions,
>(options?: Options | GraffitiSession | null): Options | GraffitiReadOptions {
  return options && typeof options === "object" && "actor" in options
    ? { session: options as GraffitiSession }
    : options ?? {};
}

export function unpackObjectUrl(url: string | GraffitiObjectUrl) {
  return typeof url === "string" ? url : url.url;
}

export function isActorAllowedGraffitiObject(
  object: GraffitiObjectBase,
  session?: GraffitiSession | null,
) {
  return (
    // If there is no allowed list, the actor is allowed.
    !Array.isArray(object.allowed) ||
    // Otherwise...
    (typeof session?.actor === "string" &&
      // The actor must be the creator of the object
      (object.actor === session.actor ||
        // Or be on the allowed list
        object.allowed.includes(session.actor)))
  );
}

export function maskGraffitiObject(
  object: GraffitiObjectBase,
  channels: string[],
  actor?: string | null,
): GraffitiObjectBase {
  // If the actor is the creator, return the object as is
  if (actor === object.actor) return object;

  // If there is an allowed list, mask it to only include the actor
  // (This assumes the actor is already allowed to access the object)
  const allowedMasked = object.allowed && actor ? [actor] : undefined;
  // Mask the channels to only include the channels that are being queried
  const channelsMasked = object.channels.filter((c) => channels.includes(c));

  return {
    ...object,
    ...(allowedMasked ? { allowed: allowedMasked } : {}),
    channels: channelsMasked,
  };
}

export function isMediaAcceptable(
  mediaType: string,
  acceptableMediaTypes: string[],
): boolean {
  const [type, subtype] = mediaType.toLowerCase().split(";")[0].split("/");

  if (!type || !subtype) return false;

  return acceptableMediaTypes.some((acceptable) => {
    const [accType, accSubtype] = acceptable
      .toLowerCase()
      .split(";")[0]
      .split("/");

    if (!accType || !accSubtype) return false;

    return (
      (accType === type || accType === "*") &&
      (accSubtype === subtype || accSubtype === "*")
    );
  });
}

/**
 * Recognize byte strings within Graffiti objects
 */
export function isGraffitiByteString(value: unknown): value is Blob {
  if (!value || typeof value !== "object" || !("arrayBuffer" in value)) return false;
  try {
    // The native getter checks the Blob's internal state across realms.
    Object.getOwnPropertyDescriptor(Blob.prototype, "size")!.get!.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Snapshot Graffiti data.
 *
 * Non-serialable data is dropped:
 * - Undefined, function, and symbol values are omitted from records and become null in arrays.
 * - Blob MIME types, file metadata, and caller-defined properties are dropped.
 */
export function cloneGraffitiData<T>(data: T): T;
export function cloneGraffitiData(data: unknown): unknown {
  return mapGraffitiData(data, (blob) => new Blob([blob]));
}

function mapGraffitiData(data: unknown, mapBlob: (blob: Blob) => unknown): unknown {
  if (typeof data === "function" || typeof data === "symbol") return undefined;
  if (data === null || typeof data !== "object") return data;
  if (isGraffitiByteString(data)) return mapBlob(data);
  if (Array.isArray(data)) {
    return Array.from(data, (item) => mapGraffitiData(item, mapBlob) ?? null);
  }
  return Object.fromEntries(
    Object.entries(data)
      .map(([key, value]) => [key, mapGraffitiData(value, mapBlob)])
      .filter(([, value]) => value !== undefined),
  );
}

/** A posted object, including a masked one, already has both identity fields. @internal */
export function isPostedObject(object: GraffitiPostObject<{}> | GraffitiObjectBase): object is GraffitiObjectBase {
  return typeof object.url === "string" && typeof object.actor === "string";
}

/**
 * Return the uncompressed DAG-CBOR byte length of a posted object.
 */
export async function objectSize(object: GraffitiObjectBase): Promise<number> {
  let payloadSize = 0;
  const metadata = mapGraffitiData(object, (blob) => {
    // The CBOR integer N and the header of a byte string of length N have equal widths.
    const length: number = Object.getOwnPropertyDescriptor(Blob.prototype, "size")!.get!.call(blob);
    payloadSize += length;
    return length;
  });
  const [{ encodedLength }, { encodeOptions }] = await Promise.all([
    import("cborg/length"),
    import("@ipld/dag-cbor"),
  ]);
  return encodedLength(metadata, encodeOptions) + payloadSize;
}

export const DEFAULT_DISCOVER_MAX_SIZE = 32 * 1024;

/**
 * Whether the masked object fits the discovery size limit.
 */
export async function fitsMaxSize(object: GraffitiObjectBase, maxSize = DEFAULT_DISCOVER_MAX_SIZE): Promise<boolean> {
  return maxSize === Infinity || await objectSize(object) <= maxSize;
}

/**
 * Check the size of a visible object before returning it.
 */
export async function limitObjectSize<T extends GraffitiObjectBase>(
  object: T,
  maxSize = Infinity,
): Promise<T> {
  if (await fitsMaxSize(object, maxSize)) return object;
  throw new GraffitiErrorNotFound("Object not found");
}

// A visitor can replace a byte string immediately or after reading a Blob.
function copyByteStrings<T>(
  value: object,
  isByteString: (item: unknown) => item is T,
  visit: (bytes: T, replace: (replacement: Blob | Uint8Array) => void) => void,
): object {
  const copy = Array.isArray(value) ? Array.from(value) : { ...value };
  for (const [key, item] of Object.entries(copy)) {
    if (isByteString(item)) {
      visit(item, (replacement) => Reflect.set(copy, key, replacement));
    } else if (item !== null && typeof item === "object" &&
        (Array.isArray(item) || Object.prototype.toString.call(item) === "[object Object]")) {
      Reflect.set(copy, key, copyByteStrings(item, isByteString, visit));
    }
  }
  return copy;
}

/**
 * Copy a decoded Graffiti object value, turning its nested byte arrays into
 * immutable Blobs. The caller can continue to use or modify the original arrays.
 * @internal
 */
export function byteArraysToBlobs(value: Record<string, unknown>): Record<string, unknown> {
  return copyByteStrings(value, ArrayBuffer.isView, (bytes, replace) => {
    replace(new Blob([bytes as ArrayBufferView<ArrayBuffer>]));
  }) as Record<string, unknown>;
}

// The same Blob can be encoded for storage and several recipients. Share its
// read, but let GC reclaim the buffer while the application keeps the Blob.
const blobBytes = new WeakMap<Blob, WeakRef<Promise<Uint8Array>>>();

function readBlob(blob: Blob): Promise<Uint8Array> {
  let bytes = blobBytes.get(blob)?.deref();
  if (!bytes) {
    bytes = Blob.prototype.arrayBuffer.call(blob).then(buffer => new Uint8Array(buffer)).catch(error => {
      blobBytes.delete(blob);
      throw error;
    });
    blobBytes.set(blob, new WeakRef(bytes));
  }
  return bytes;
}

/**
 * Encode Graffiti data as DAG-CBOR, including nested Blobs as byte strings.
 * Use maxBytes to limit the byte length of the complete encoding.
 */
export async function graffitiToCBOR(
  data: unknown,
  { maxBytes = Infinity }: { maxBytes?: number } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new RangeError("maxBytes must be a nonnegative safe integer or Infinity");
  }
  const reads: Array<() => Promise<void>> = [];
  let blobBytesTotal = 0;
  // Visit the root as an array element so it can be a byte string itself.
  const values = copyByteStrings([data], isGraffitiByteString, (blob, replace) => {
    // Blob payloads alone can exceed the limit before any bytes are read.
    blobBytesTotal += blob.size;
    if (blobBytesTotal > maxBytes) throw new Error("The object is too large");
    reads.push(async () => replace(await readBlob(blob)));
  }) as unknown[];
  for (const read of reads) await read();
  const { encode } = await import("@ipld/dag-cbor");
  const bytes = encode(values[0]) as Uint8Array<ArrayBuffer>;
  if (bytes.byteLength > maxBytes) throw new Error("The object is too large");
  return bytes;
}

/**
 * Decode DAG-CBOR into Graffiti data. Each byte string becomes an immutable Blob.
 */
export async function cborToGraffiti<T = unknown>(
  bytes: Uint8Array | ArrayBuffer,
): Promise<T> {
  const { decode } = await import("@ipld/dag-cbor");
  return byteArraysToBlobs({ value: decode(bytes) }).value as T;
}

const COMPILED_SCHEMA_CACHE_LIMIT = 128;
type SchemaCompiler = (schema: JSONSchema) => ReturnType<Ajv["compile"]>;
let compilerInitialization: Promise<SchemaCompiler> | undefined;
const compiledSchemas = new Map<string, ReturnType<Ajv["compile"]>>();
function useSchemaCompiler(): Promise<SchemaCompiler> {
  if (!compilerInitialization) {
    compilerInitialization = import("ajv")
      .then(({ default: Ajv }) => {
        // Share the expensive meta-schema validator, but never register query
        // schemas in it. Each cache miss gets an isolated compiler so neither
        // identifiers nor AJV's generated-code references leak across queries.
        const metaValidator = new Ajv({ strict: false });
        const byteStringSchema = { graffitiByteString: true };
        return (schema: JSONSchema) => {
          metaValidator.validateSchema(schema, true);
          // The shared validator just checked the schema; do not repeat that
          // compilation in the short-lived query compiler.
          const ajv = new Ajv({ strict: false, validateSchema: false });
          ajv.addKeyword({
            keyword: "graffitiByteString",
            // Only the registered schema gives this keyword meaning.
            compile: (_, parentSchema) =>
              parentSchema === byteStringSchema
                ? isGraffitiByteString
                : () => true,
          });
          ajv.addSchema(byteStringSchema, GraffitiBytesJSONSchema.$ref);
          return ajv.compile(schema);
        };
      })
      .catch((error) => {
        compilerInitialization = undefined;
        throw error;
      });
  }
  return compilerInitialization;
}

/**
 * Compile a self-contained {@link GraffitiObject} JSON schema into a type guard function.
 */
export async function compileGraffitiObjectSchema<Schema extends JSONSchema>(
  schema: Schema,
) {
  const compile = await useSchemaCompiler();
  try {
    const key = JSON.stringify(schema);
    let cached = compiledSchemas.get(key);
    if (cached) {
      // Refresh insertion order for bounded least-recently-used eviction.
      compiledSchemas.delete(key);
      compiledSchemas.set(key, cached);
    } else {
      // Compile a snapshot: callers may mutate and reuse a schema object, and
      // validators must keep the schema they were originally compiled from.
      const snapshot = JSON.parse(key) as JSONSchema;
      cached = compile(snapshot);
      compiledSchemas.set(key, cached);
    }
    if (compiledSchemas.size > COMPILED_SCHEMA_CACHE_LIMIT) {
      const oldestKey = compiledSchemas.keys().next().value!;
      compiledSchemas.delete(oldestKey);
    }
    // Force the validation guard because json-schema-to-ts supplies the type.
    return cached as (
      data: GraffitiObjectBase,
    ) => data is GraffitiObject<Schema>;
  } catch (error) {
    throw new GraffitiErrorInvalidSchema(
      error instanceof Error ? error.message : String(error),
    );
  }
}
