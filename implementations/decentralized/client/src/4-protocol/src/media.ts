import {
  type Graffiti,
  type GraffitiObjectBase,
  type GraffitiSession,
  GraffitiErrorTooLarge,
  GraffitiErrorNotAcceptable,
} from "@graffiti-garden/api";
import {
  normalizeGraffitiReadOptions,
  isMediaAcceptable,
} from "@graffiti-garden/api/utilities";
import type { JSONSchema } from "json-schema-to-ts";
import { randomBytes } from "@noble/hashes/utils.js";
import { encodingMethods } from "./methods.js";
import type { Protocol } from "../index.js";
import type { PostData } from "./storage-records.js";

const MEDIA_OBJECT_SCHEMA = {
  properties: {
    value: {
      properties: {
        type: { type: "string" },
        size: { type: "number" },
        key: { type: "string" },
      },
      required: ["type", "size", "key"],
    },
  },
} as const satisfies JSONSchema;

// Old media descriptors have no kind. Until we retire the media API, mark
// posts that look like one so deleteMedia can't delete the file at that key.
export function legacyObjectKind({ key, type, size }: Record<string, unknown>) {
  if (typeof key === "string" && typeof type === "string" && typeof size === "number")
    return "object";
}

/** Media bytes live under their own bucket key. A verified Graffiti record
 * identifies their author, declared length, type and location. */
export class Media {
  constructor(
    private readonly protocol: Pick<
      Protocol,
      | "prepareForStorage"
      | "publishRecord"
      | "objectStorageKeys"
      | "getRecord"
      | "deleteRecord"
      | "sessions"
      | "buckets"
      | "bucketFor"
      | "stringEncoder"
    >,
  ) {}

  /** Store the media descriptor in a bucket and then announce it. */
  private async storeAndAnnounce(
    {
      object,
      ...data
    }: PostData & { object: GraffitiObjectBase; recordBytes: Uint8Array },
    session: GraffitiSession,
  ) {
    const { serviceEndpoint, token } =
      this.protocol.sessions.resolveSession(session).storageBucket;
    const { key } = data.storageReference;
    try {
      await this.protocol.publishRecord({ object, data }, session);
    } catch (error) {
      // Roll back on failure. Even a failed upload may have reached
      // the bucket before the response was lost.
      try {
        await this.protocol.buckets.delete(serviceEndpoint, key, token);
        await this.protocol.objectStorageKeys.forget(object.url, key);
      } catch (cleanup) {
        console.warn("Could not remove an incomplete upload", cleanup);
      }
      throw error;
    }
  }

  postMedia: Graffiti["postMedia"] = async (...args) => {
    const [media, session] = args;

    const type = media.data.type;

    const resolvedSession = this.protocol.sessions.resolveSession(session);
    const bucketEndpoint = resolvedSession.storageBucket.serviceEndpoint;

    // Generate a random storage key
    const key = await this.protocol.stringEncoder.encode(
      encodingMethods.string,
      randomBytes(32),
    );

    // Store the media at that key
    await this.protocol.buckets.put(
      bucketEndpoint,
      key,
      new Uint8Array(await media.data.arrayBuffer()),
      resolvedSession.storageBucket.token,
    );

    // Store the descriptor as media, outside the ordinary object API.
    try {
      this.protocol.sessions.resolveSession(session);
      const descriptor = await this.protocol.prepareForStorage<
        typeof MEDIA_OBJECT_SCHEMA
      >(
        {
          value: {
            key,
            type,
            size: media.data.size,
          },
          channels: [],
          allowed: media.allowed,
        },
        session.actor,
        "media",
      );
      await this.storeAndAnnounce(descriptor, session);
      return descriptor.object.url;
    } catch (error) {
      await this.protocol.buckets
        .delete(bucketEndpoint, key, resolvedSession.storageBucket.token)
        .catch((rollbackError) =>
          console.error("Could not roll back stored media:", rollbackError),
        );
      throw error;
    }
  };

  getMedia: Graffiti["getMedia"] = async (...args) => {
    const [mediaUrl, accept, options] = args;
    const { session, refresh = false } = normalizeGraffitiReadOptions(options);

    if (
      accept?.maxBytes !== undefined &&
      (!Number.isSafeInteger(accept.maxBytes) || accept.maxBytes < 0)
    ) {
      throw new TypeError("maxBytes must be a nonnegative safe integer");
    }

    const object = await this.protocol.getRecord<typeof MEDIA_OBJECT_SCHEMA>(
      "media",
      mediaUrl,
      MEDIA_OBJECT_SCHEMA,
      { session, refresh },
    );

    const { key, type, size } = object.value;

    if (accept?.maxBytes !== undefined && size > accept.maxBytes) {
      throw new GraffitiErrorTooLarge("File size exceeds limit");
    }

    // Make sure it adheres to requirements.accept
    if (accept?.types) {
      if (!isMediaAcceptable(type, accept.types)) {
        throw new GraffitiErrorNotAcceptable(`Unacceptable media type, ${type}`);
      }
    }

    const storageBucketEndpoint = await this.protocol.bucketFor(object.actor);

    const data = await this.protocol.buckets.get(storageBucketEndpoint, key, {
      maxBytes: size,
      refresh,
    });

    const blob = new Blob([data.slice()], { type });

    return {
      data: blob,
      actor: object.actor,
      allowed: object.allowed,
    };
  };

  deleteMedia: Graffiti["deleteMedia"] = async (...args) => {
    const [mediaUrl, session] = args;

    const resolvedSession = this.protocol.sessions.resolveSession(session);
    const bucketEndpoint = resolvedSession.storageBucket.serviceEndpoint;

    const object = await this.protocol.getRecord(
      "media",
      mediaUrl,
      MEDIA_OBJECT_SCHEMA,
      { session },
    );
    await this.protocol.deleteRecord({ object, kind: "media" }, session);
    await this.protocol.buckets.delete(
      bucketEndpoint,
      object.value.key,
      resolvedSession.storageBucket.token,
    );
  };
}
