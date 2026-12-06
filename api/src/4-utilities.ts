import type {
  GraffitiObject,
  GraffitiObjectBase,
  GraffitiObjectUrl,
  GraffitiSession,
  GraffitiReadOptions,
} from "./2-types.js";
import { GraffitiBytesJSONSchema } from "./2-types.js";
import { GraffitiErrorInvalidSchema } from "./3-errors.js";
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
  if (typeof data === "function" || typeof data === "symbol") return undefined;
  if (data === null || typeof data !== "object") return data;
  if (isGraffitiByteString(data)) return new Blob([data]);
  if (Array.isArray(data)) {
    return Array.from(data, (item) => cloneGraffitiData(item) ?? null);
  }
  return Object.fromEntries(
    Object.entries(data)
      .map(([key, value]) => [key, cloneGraffitiData(value)])
      .filter(([, value]) => value !== undefined),
  );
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
