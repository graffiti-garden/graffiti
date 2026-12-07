import type {
  Graffiti,
  GraffitiObjectBase,
  GraffitiObject,
  JSONSchema,
  GraffitiSession,
  GraffitiObjectStreamEntry,
  GraffitiObjectStream,
  GraffitiObjectStreamTombstone,
} from "@graffiti-garden/api";
import {
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  GraffitiErrorForbidden,
  GraffitiErrorCursorExpired,
} from "@graffiti-garden/api";
import {
  randomBase64,
  decodeObjectUrl,
  encodeObjectUrl,
  stripGraffitiUrlAddendums,
} from "./utilities.js";
import {
  isPostedObject,
  graffitiToCBOR,
  cborToGraffiti,
  normalizeGraffitiReadOptions,
  unpackObjectUrl,
  maskGraffitiObject,
  isActorAllowedGraffitiObject,
  compileGraffitiObjectSchema,
  cloneGraffitiData,
  objectSize,
} from "@graffiti-garden/api/utilities";
import { base64 } from "multiformats/bases/base64";

const DATABASE_VERSION = 2;
const DISCOVER_CURSOR_PREFIX = `discover:v${DATABASE_VERSION}:`;

function localObject(
  { value, channels, allowed }: Pick<GraffitiObjectBase, "value" | "channels" | "allowed">,
  actor: string,
  id: string,
): GraffitiObjectBase {
  return { value, channels, ...(allowed ? { allowed } : {}), actor, url: encodeObjectUrl(actor, id) };
}

function versionedDatabaseName(name: string) {
  const versionedPath = (path: string) => `${path.replace(/\/+$/, "")}-v${DATABASE_VERSION}`;
  if (/^https?:\/\//i.test(name)) {
    const url = new URL(name);
    url.pathname = versionedPath(url.pathname);
    return url.href;
  }
  return versionedPath(name);
}

/**
 * Constructor options for the GraffitiPoubchDB class.
 */
export interface GraffitiLocalOptions {
  /**
   * Options to pass to the PouchDB constructor.
   * The base name defaults to `graffitiDb`. The storage version is appended
   * to the database name (for example, `graffitiDb-v2`).
   *
   * See the [PouchDB documentation](https://pouchdb.com/api.html#create_database)
   * for available options.
   */
  pouchDBOptions?: PouchDB.Configuration.DatabaseConfiguration;
  /**
   * Wait at least this long (in milliseconds) before continuing a stream.
   * A basic form of rate limiting. Defaults to 2 seconds.
   */
  continueBuffer?: number;
}

type GraffitiObjectData = {
  // Internal storage metadata, never taken from the caller's object value.
  kind: "object" | "media";
  tombstone: boolean;
  // Base64-encoded DAG-CBOR.
  value: string;
  channels: string[];
  allowed?: string[] | null;
  lastModified: number;
};

type ContinueDiscoverParams = {
  lastDiscovered: number;
  ifModifiedSince: number;
};

async function readObject(
  doc: GraffitiObjectData & PouchDB.Core.IdMeta,
): Promise<GraffitiObjectBase> {
  const { _id: url, channels, allowed } = doc;
  const { actor } = decodeObjectUrl(url);
  const value = await cborToGraffiti<GraffitiObjectBase["value"]>(base64.baseDecode(doc.value));
  return { url, actor, channels, allowed, value };
}

/**
 * An implementation of only the database operations of the
 * GraffitiAPI without synchronization or session management.
 */
export class GraffitiLocalObjects {
  protected db_: Promise<PouchDB.Database<GraffitiObjectData>> | undefined;
  protected readonly options: GraffitiLocalOptions;

  get db() {
    if (!this.db_) {
      this.db_ = (async () => {
        const { default: PouchDB } = await import("pouchdb");
        const { name = "graffitiDb", ...pouchDbOptions } = this.options.pouchDBOptions ?? {};
        const db = new PouchDB<GraffitiObjectData>(
          versionedDatabaseName(name),
          pouchDbOptions,
        );
        await db
          //@ts-ignore
          .put({
            _id: "_design/indexes",
            views: {
              objectsPerChannelAndLastModified: {
                map: function (object: GraffitiObjectData) {
                  const paddedLastModified = object.lastModified
                    .toString()
                    .padStart(15, "0");
                  object.channels.forEach(function (channel) {
                    const id =
                      encodeURIComponent(channel) + "/" + paddedLastModified;
                    //@ts-ignore
                    emit(id);
                  });
                }.toString(),
              },
            },
          })
          //@ts-ignore
          .catch((error) => {
            if (
              error &&
              typeof error === "object" &&
              "name" in error &&
              error.name === "conflict"
            ) {
              // Design document already exists
              return;
            } else {
              throw error;
            }
          });
        return db;
      })();
    }
    return this.db_;
  }

  protected async getOperationClock() {
    return Number((await (await this.db).info()).update_seq);
  }

  constructor(options?: GraffitiLocalOptions) {
    this.options = options ?? {};
  }

  get = <Schema extends JSONSchema>(...args: Parameters<typeof Graffiti.prototype.get<Schema>>) =>
    this.getRecord<Schema>("object", ...args);

  async getRecord<Schema extends JSONSchema>(
    kind: "object" | "media",
    ...args: Parameters<typeof Graffiti.prototype.get<Schema>>
  ) {
    const [urlObject, schema, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    const url = stripGraffitiUrlAddendums(unpackObjectUrl(urlObject));

    let doc: GraffitiObjectData & PouchDB.Core.IdMeta;
    try {
      doc = await (await this.db).get(url);
    } catch (error) {
      throw new GraffitiErrorNotFound(
        "The object you are trying to get either does not exist or you are not allowed to see it",
      );
    }

    if (doc.tombstone || doc.kind !== kind) {
      throw new GraffitiErrorNotFound(
        "The object you are trying to get either does not exist or you are not allowed to see it",
      );
    }

    const object = await readObject(doc);
    if (!isActorAllowedGraffitiObject(object, session)) {
      throw new GraffitiErrorNotFound(
        "The object you are trying to get either does not exist or you are not allowed to see it",
      );
    }

    // Mask out the allowed list and channels
    // if the user is not the owner
    const masked = maskGraffitiObject(object, [], session?.actor);

    const validate = await compileGraffitiObjectSchema(schema);
    if (!validate(masked)) {
      throw new GraffitiErrorSchemaMismatch();
    }
    return masked;
  }

  delete: Graffiti["delete"] = (...args) => this.deleteRecord("object", ...args);

  async deleteRecord(kind: "object" | "media", ...args: Parameters<Graffiti["delete"]>) {
    const [urlObject, session] = args;

    const url = stripGraffitiUrlAddendums(unpackObjectUrl(urlObject));
    const { actor } = decodeObjectUrl(url);
    if (actor !== session.actor) {
      throw new GraffitiErrorForbidden(
        "You cannot delete an object that you did not create.",
      );
    }

    let doc: GraffitiObjectData & PouchDB.Core.IdMeta & PouchDB.Core.GetMeta;
    try {
      doc = await (await this.db).get(url);
    } catch {
      throw new GraffitiErrorNotFound("Object not found.");
    }

    if (doc.tombstone || doc.kind !== kind) {
      throw new GraffitiErrorNotFound("Object not found.");
    }

    // Set the tombstone and update lastModified
    doc.tombstone = true;
    doc.lastModified = await this.getOperationClock();
    try {
      await (await this.db).put(doc);
    } catch {
      throw new GraffitiErrorNotFound("Object not found.");
    }

    return readObject(doc);
  }

  post = <Schema extends JSONSchema>(...args: Parameters<typeof Graffiti.prototype.post<Schema>>) =>
    this.postRecord<Schema>("object", ...args);

  /** Prepare an object's final identity without writing it to the database. */
  async preparePost<Schema extends JSONSchema>(
    ...[partial, session]: Parameters<typeof Graffiti.prototype.post<Schema>>
  ) {
    return {
      object: localObject(cloneGraffitiData(partial), session.actor, randomBase64()) as GraffitiObject<Schema>,
    };
  }

  /** Publish the object under its prepared URL. */
  async postPrepared(
    post: { object: GraffitiObjectBase },
    session: GraffitiSession,
  ) {
    await this.storePrepared("object", post.object, session);
  }

  async postRecord<Schema extends JSONSchema>(
    kind: "object" | "media",
    ...args: Parameters<typeof Graffiti.prototype.post<Schema>>
  ): Promise<GraffitiObject<Schema>> {
    const { object } = await this.preparePost<Schema>(...args);
    await this.storePrepared(kind, object, args[1]);
    return object;
  }

  private async storePrepared(
    kind: "object" | "media",
    object: GraffitiObjectBase,
    session: GraffitiSession,
  ) {
    if (
      object.actor !== session.actor ||
      decodeObjectUrl(object.url).actor !== session.actor
    ) {
      throw new GraffitiErrorForbidden("Cannot publish another actor's object");
    }
    const { value, channels, allowed } = object;
    const db = await this.db;
    try {
      await db.put({
        _id: object.url,
        kind,
        value: base64.baseEncode(await graffitiToCBOR(value)),
        channels,
        allowed,
        lastModified: await this.getOperationClock(),
        tombstone: false,
      });
    } catch (error) {
      if (!(error && typeof error === "object" && "status" in error && error.status === 409)) {
        throw error;
      }
      // Prepared data is unchanged between attempts. A conflict means this
      // object is already stored; leave its existing revision alone.
    }
  }

  objectSize: Graffiti["objectSize"] = async (object, session) => {
    if (isPostedObject(object)) return objectSize(object);
    if (!session) return Infinity;
    // All local IDs are unpadded base64url encodings of 32 bytes.
    return objectSize(localObject(object, session.actor, "A".repeat(43)));
  };

  protected async *discoverMeta<Schema extends JSONSchema>(
    args: Parameters<typeof Graffiti.prototype.discover<Schema>>,
    continueParams?: {
      lastDiscovered: number;
      ifModifiedSince: number;
    },
  ): AsyncGenerator<
    GraffitiObjectStreamEntry<Schema> | GraffitiObjectStreamTombstone,
    ContinueDiscoverParams
  > {
    // If we are continuing a discover, make sure to wait at
    // least 1 second since the last poll to start a new one.
    if (continueParams) {
      const continueBuffer = this.options.continueBuffer ?? 1000;
      const timeElapsedSinceLastDiscover =
        Date.now() - continueParams.lastDiscovered;
      if (timeElapsedSinceLastDiscover < continueBuffer) {
        // Continue was called too soon,
        // wait a bit before continuing
        await new Promise((resolve) =>
          setTimeout(resolve, continueBuffer - timeElapsedSinceLastDiscover),
        );
      }
    }

    const [discoverChannels, schema, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    const validate = await compileGraffitiObjectSchema(schema);
    const startKeySuffix = continueParams
      ? continueParams.ifModifiedSince.toString().padStart(15, "0")
      : "";
    const endKeySuffix = "\uffff";

    const processedUrls = new Set<string>();

    const startTime = await this.getOperationClock();

    for (const channel of discoverChannels) {
      const keyPrefix = encodeURIComponent(channel) + "/";
      const startkey = keyPrefix + startKeySuffix;
      const endkey = keyPrefix + endKeySuffix;

      const result = await (
        await this.db
      ).query<GraffitiObjectData>("indexes/objectsPerChannelAndLastModified", {
        startkey,
        endkey,
        include_docs: true,
      });

      for (const row of result.rows) {
        const doc = row.doc;
        if (!doc || doc.kind !== "object") continue;
        // A publication arriving after the query's cutoff belongs to the next
        // continuation, even if the view already includes it.
        if (doc.lastModified >= startTime) continue;

        const url = doc._id;

        if (processedUrls.has(url)) continue;
        processedUrls.add(url);

        // If this is not a continuation, skip tombstones
        if (!continueParams && doc.tombstone) continue;

        const object = await readObject(doc);
        if (!isActorAllowedGraffitiObject(object, session)) continue;

        const masked = maskGraffitiObject(
          object,
          discoverChannels,
          session?.actor,
        );

        if (!validate(masked)) continue;

        yield doc.tombstone
          ? {
              tombstone: true,
              object: masked,
            }
          : { object: masked };
      }
    }

    return {
      lastDiscovered: Date.now(),
      ifModifiedSince: startTime,
    };
  }

  protected discoverCursor(
    args: Parameters<typeof Graffiti.prototype.discover<{}>>,
    continueParams: {
      lastDiscovered: number;
      ifModifiedSince: number;
    },
  ): string {
    const [channels, schema, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    return (
      DISCOVER_CURSOR_PREFIX +
      JSON.stringify({
        channels,
        schema,
        continueParams,
        actor: session?.actor,
      })
    );
  }

  protected async *discoverContinue<Schema extends JSONSchema>(
    args: Parameters<typeof Graffiti.prototype.discover<Schema>>,
    continueParams: {
      lastDiscovered: number;
      ifModifiedSince: number;
    },
    session?: GraffitiSession | null,
  ): GraffitiObjectStream<Schema> {
    if (session?.actor !== normalizeGraffitiReadOptions(args[2]).session?.actor) {
      throw new GraffitiErrorForbidden(
        "Cannot continue a cursor started by another actor",
      );
    }
    const iterator = this.discoverMeta<Schema>(args, continueParams);

    while (true) {
      const result = await iterator.next();
      if (result.done) {
        return {
          cursor: this.discoverCursor(args, result.value),
        };
      }
      yield result.value;
    }
  }

  discover: Graffiti["discover"] = (...args) => {
    const [channels, schema, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    const iterator = this.discoverMeta<(typeof args)[1]>([
      channels,
      schema,
      { session },
    ]);

    const this_ = this;
    return (async function* () {
      while (true) {
        const result = await iterator.next();
        if (result.done) {
          return {
            cursor: this_.discoverCursor(args, result.value),
          };
        }
        // Make sure to filter out tombstones
        if (result.value.tombstone) continue;
        yield result.value;
      }
    })();
  };

  // @ts-ignore
  continueDiscover: Graffiti["continueDiscover"] = (...args) => {
    const [cursor, options] = args;
    const { session } = normalizeGraffitiReadOptions(options);
    if (cursor.startsWith(DISCOVER_CURSOR_PREFIX)) {
      // TODO: use AJV here
      const { channels, schema, actor, continueParams } = JSON.parse(
        cursor.slice(DISCOVER_CURSOR_PREFIX.length),
      );
      if (actor && actor !== session?.actor) {
        return (async function* () {
          throw new GraffitiErrorForbidden(
            "Cannot continue a cursor started by another actor",
          );
        })();
      }
      return this.discoverContinue<{}>(
        [channels, schema, { session }],
        continueParams,
        session,
      );
    } else {
      return (async function* () {
        throw new GraffitiErrorCursorExpired("Cursor not found");
      })();
    }
  };
}
