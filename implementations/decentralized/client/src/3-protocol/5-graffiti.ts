import type { JSONSchema } from "json-schema-to-ts";
import {
  normalizeGraffitiReadOptions,
  GraffitiErrorNotFound,
  maskGraffitiObject,
  type Graffiti,
  type GraffitiLoginEvent,
  type GraffitiObjectBase,
  type GraffitiSession,
  type GraffitiObject,
  unpackObjectUrl,
  compileGraffitiObjectSchema,
  GraffitiErrorSchemaMismatch,
  GraffitiErrorForbidden,
  GraffitiErrorTooLarge,
  isMediaAcceptable,
  GraffitiErrorNotAcceptable,
  GraffitiErrorCursorExpired,
  GraffitiErrorInvalidSchema,
  type GraffitiObjectStream,
  type GraffitiObjectStreamError,
  type GraffitiObjectStreamEntry,
  type GraffitiObjectStreamTombstone,
} from "@graffiti-garden/api";
import { randomBytes } from "@noble/hashes/utils.js";
import {
  encode as dagCborEncode,
  decode as dagCborDecode,
} from "@ipld/dag-cbor";

import { DecentralizedIdentifiers } from "../1-services/2-dids";
import { Authorization } from "../1-services/1-authorization";
import { StorageBuckets } from "../1-services/3-storage-buckets";
import {
  Inboxes,
  MESSAGE_METADATA_KEY,
  MESSAGE_OBJECT_KEY,
  MESSAGE_TAGS_KEY,
  PINNED_BY_ME_KEY,
  type InboxMessage,
  type Message,
} from "../1-services/4-inboxes";
import { InboxHistory, type MessageStream, type InboxReadOptions } from "./4-discovery/inbox-history";
import { createMessageStore, type MessageStore } from "./4-discovery/message-store";
import { VerificationState, type MessageState } from "./4-discovery/verification-state";
import { GraffitiErrorUnauthorized } from "../1-services/utilities";

import {
  StringEncoder,
  STRING_ENCODER_METHOD_BASE64URL,
} from "../2-primitives/1-string-encoding";
import { ContentAddresses, CONTENT_ADDRESS_METHOD_SHA256 } from "../2-primitives/2-content-addresses";
import {
  CHANNEL_ATTESTATION_METHOD_SHA256_ED25519,
  ChannelAttestations,
  channelLookupTag,
  matchChannels,
  type ChannelMask,
} from "../2-primitives/3-channel-attestations";
import { AllowedAttestations } from "../2-primitives/4-allowed-attestations";

import type { LoginAttempt } from "./1-sessions/login-attempt";
import { Handles } from "./2-handles";
import {
  Sessions,
  DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX,
  DID_SERVICE_TYPE_GRAFFITI_INBOX,
  DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET,
  DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET,
} from "./1-sessions/sessions";
import {
  decodeObjectUrl,
  stripGraffitiUrlAddendums,
  MAX_OBJECT_SIZE_BYTES,
  ObjectEncoding,
  RECORD_KIND_KEY,
  RECORD_KIND_OBJECT,
  RECORD_KIND_MEDIA,
  RecordKindSchema,
  type RecordKind,
} from "./3-object-encoding";

import { GraffitiModal } from "@graffiti-garden/modal";
import {
  type infer as infer_,
  custom,
  string,
  boolean,
  looseObject,
  literal,
  nullable,
  strictObject,
  array,
  int,
  nonnegative,
  optional,
  extend,
  union,
  record,
  url,
} from "zod/mini";

const Uint8ArraySchema = custom<Uint8Array>(
  (v): v is Uint8Array => v instanceof Uint8Array,
);
const MESSAGE_DATA_STORAGE_BUCKET_KEY = "k";
const MessageMetadataBaseSchema = strictObject({
  [RECORD_KIND_KEY]: optional(RecordKindSchema),
  [MESSAGE_DATA_STORAGE_BUCKET_KEY]: string(),
});
const MESSAGE_DATA_ALLOWED_TICKETS_KEY = "s";
const MessageMetaDataSelfSchema = extend(MessageMetadataBaseSchema, {
  [MESSAGE_DATA_ALLOWED_TICKETS_KEY]: optional(array(Uint8ArraySchema)),
});
const MESSAGE_DATA_ALLOWED_TICKET_KEY = "a";
const MESSAGE_DATA_ALLOWED_TICKET_INDEX_KEY = "i";
const MessageMetadataPrivateSchema = extend(MessageMetadataBaseSchema, {
  [MESSAGE_DATA_ALLOWED_TICKET_KEY]: Uint8ArraySchema,
  [MESSAGE_DATA_ALLOWED_TICKET_INDEX_KEY]: optional(int().check(nonnegative())), // Legacy messages.
});
const MessageMetadataSchema = union([
  MessageMetadataBaseSchema,
  MessageMetaDataSelfSchema,
  MessageMetadataPrivateSchema,
]);
type MessageMetadataBase = infer_<typeof MessageMetadataBaseSchema>;
type MessageMetadata = infer_<typeof MessageMetadataSchema>;

export interface GraffitiDecentralizedOptions {
  identityCreatorEndpoint?: string;
  defaultInboxEndpoints?: string[];
  /** For login hosts that already have the application in the preceding history entry. */
  replaceInitialLoginHistoryEntry?: boolean;
}

const CONCURRENCY = 128;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const MAX_RETRIES_PER_POLL = 32;
const LOCAL_STORAGE_REMEMBERED_HANDLE_KEY = "graffiti-login-remembered-handle";

// @ts-ignore
export class GraffitiDecentralized implements Graffiti {
  protected readonly dids = new DecentralizedIdentifiers();
  protected readonly authorization = new Authorization();
  protected readonly storageBuckets = new StorageBuckets();
  protected readonly inboxes = new Inboxes();
  private messageStore_: Promise<MessageStore> | undefined;
  protected readonly openMessageStore = () => this.messageStore_ ??= createMessageStore();
  protected readonly inboxHistory = new InboxHistory(this.inboxes, this.openMessageStore);
  protected readonly verification = new VerificationState();

  protected readonly stringEncoder = new StringEncoder();
  protected readonly contentAddresses = new ContentAddresses();
  protected readonly channelAttestations = new ChannelAttestations();
  protected readonly allowedAttestations = new AllowedAttestations();

  protected readonly sessions = new Sessions({
    dids: this.dids,
    authorization: this.authorization,
    storageBuckets: this.storageBuckets,
    inboxes: this.inboxes,
  });
  protected readonly handles = new Handles({ dids: this.dids });
  protected readonly objectEncoding = new ObjectEncoding({
    stringEncoder: this.stringEncoder,
    contentAddresses: this.contentAddresses,
    channelAttestations: this.channelAttestations,
    allowedAttestations: this.allowedAttestations,
  });

  protected readonly modal: GraffitiModal | undefined =
    typeof window === "undefined"
      ? undefined
      : new GraffitiModal({
          ariaLabel: "Graffiti Log In",
          useTemplateHTML: () =>
            import("./login-dialog.html").then(({ template }) => template),
          onManualClose: () => {
            const attempt = this.sessions.loginAttempts.current;
            if (attempt) this.sessions.loginAttempts.finish(attempt, {
              error: new Error("User cancelled login"),
            });
          },
        });

  protected readonly defaultInboxEndpoints: string[];
  protected readonly identityCreatorEndpoint: string;
  protected readonly replaceInitialLoginHistoryEntry: boolean;
  constructor(options?: GraffitiDecentralizedOptions) {
    this.replaceInitialLoginHistoryEntry =
      options?.replaceInitialLoginHistoryEntry ?? false;
    if (this.replaceInitialLoginHistoryEntry) {
      this.sessions.initialAuthorizationNavigation = "replace";
    }
    this.defaultInboxEndpoints = options?.defaultInboxEndpoints ?? [
      "https://graffiti.actor/i/shared",
    ];
    this.identityCreatorEndpoint =
      options?.identityCreatorEndpoint ?? "https://graffiti.actor/create";

    this.sessions.onLoginFinish = () => this.modal?.close();
    if (this.modal) {
      this.sessions.onLoginError = async (attempt, error, actor) => {
        alert("Login failed: " + error.message);
        let handle: string | undefined;
        try {
          if (actor) handle = await this.actorToHandle(actor);
        } catch (error) {
          console.error("Failed to load handle from actor:", error);
        }
        await this.showLogin(attempt, handle);
      };
    }

    this.sessionEvents.addEventListener("login", async (event) => {
      if (!(event instanceof CustomEvent)) return;
      const detail = event.detail as GraffitiLoginEvent["detail"];
      if (detail.error) return;
      const actor = detail.session.actor;

      let handle: string | undefined;
      try {
        handle = await this.actorToHandle(actor);
      } catch (error) {
        console.error("Failed to load handle from actor:", error);
      }

      if (handle) {
        this.rememberHandleInBrowserStorage(handle);
      }
    });

    // If any methods throw an unauthorized error,
    // log out the used session
    for (const method of [
      "post",
      "get",
      "delete",
      "postMedia",
      "getMedia",
      "deleteMedia",
    ]) {
      const fn = (this as any)[method];
      (this as any)[method] = async (...args: unknown[]) => {
        try {
          return await fn(...args);
        } catch (e) {
          const session = args[args.length - 1] as any;
          await this.tryLogoutIfUnauthorized(e, session);
          throw e;
        }
      };
    }
  }

  readonly actorToHandle: Graffiti["actorToHandle"] =
    this.handles.actorToHandle.bind(this.handles);
  readonly handleToActor: Graffiti["handleToActor"] =
    this.handles.handleToActor.bind(this.handles);
  readonly sessionEvents: Graffiti["sessionEvents"] =
    this.sessions.sessionEvents;

  login: Graffiti["login"] = async (options) => {
    let attempt: LoginAttempt;
    try {
      attempt = this.sessions.loginAttempts.begin(options?.state);
    } catch (error) {
      this.sessionEvents.dispatchEvent(new CustomEvent("login", {
        detail: {
          error,
          state: options?.state,
        },
      }));
      return;
    }
    let proposedHandle: string | undefined;
    try {
      if (options?.actor) proposedHandle = await this.actorToHandle(options.actor);
    } catch (error) {
      console.error("Error fetching handle for actor:", error);
    }
    await this.showLogin(attempt, proposedHandle);
  };

  private async showLogin(attempt: LoginAttempt, proposedHandle?: string) {
    if (this.sessions.loginAttempts.current !== attempt) return;
    try {
      await this.login_(attempt, proposedHandle);
    } catch (error) {
      this.sessions.loginAttempts.finish(attempt, {
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  protected async login_(attempt: LoginAttempt, proposedHandle?: string) {
    if (typeof window !== "undefined") {
      let template: HTMLElement | undefined;
      let focusAfterOpen: HTMLElement | null = null;
      if (proposedHandle !== undefined) {
        template = await this.modal?.displayTemplate("graffiti-login-handle");
        if (this.sessions.loginAttempts.current !== attempt) return;
        const input = template?.querySelector(
          "#username",
        ) as HTMLInputElement | null;
        const rememberedHandle =
          proposedHandle || this.getRememberedHandleFromBrowserStorage();
        if (input) input.value = rememberedHandle ?? "";
        input?.addEventListener("focus", () => input?.select());
        focusAfterOpen = input;

        template
          ?.querySelector("#graffiti-login-handle-form")
          ?.addEventListener("submit", async (e) => {
            e.preventDefault();
            input?.setAttribute("disabled", "true");
            const submitButton = template?.querySelector(
              "#graffiti-login-handle-submit",
            ) as HTMLButtonElement | null;
            submitButton?.setAttribute("disabled", "true");
            submitButton && (submitButton.innerHTML = "Logging in...");

            if (!input?.value) {
              alert("No handle provided");
              this.showLogin(attempt, "");
              return;
            }

            let handle = input.value;
            if (!handle.includes(".") && !handle.startsWith("localhost")) {
              const defaultHost = new URL(this.identityCreatorEndpoint).host;
              handle = `${handle}.${defaultHost}`;
            }

            let actor: string;
            try {
              actor = await this.handleToActor(handle);
            } catch (e) {
              alert("Could not find an identity associated with that handle.");
              this.showLogin(attempt, handle);
              return;
            }

            try {
              await this.sessions.login(actor, attempt);
            } catch (e) {
              alert("Error logging in.");
              console.error(e);
              this.showLogin(attempt, handle);
            }
          });
        template
          ?.querySelector("#graffiti-login-forgot")
          ?.addEventListener("click", (e) => {
            e.preventDefault();
            void this.loginWithoutHandle(attempt).catch((error) => {
              this.sessions.loginAttempts.finish(attempt, {
                error: error instanceof Error ? error : new Error(String(error)),
              });
            });
          });
      } else {
        template = await this.modal?.displayTemplate("graffiti-login-welcome");
        if (this.sessions.loginAttempts.current !== attempt) return;
        template
          ?.querySelector("#graffiti-login-existing")
          ?.addEventListener("click", (e) => {
            e.preventDefault();
            this.showLogin(attempt, "");
          });
      }

      const createUrl = new URL(this.identityCreatorEndpoint);
      createUrl.searchParams.set(
        "redirect_uri",
        encodeURIComponent(this.sessions.loginAttempts.returnUrl(attempt)),
      );
      const createLink = template?.querySelector<HTMLAnchorElement>(
        "#graffiti-login-new",
      );
      createLink?.setAttribute("href", createUrl.toString());
      if (proposedHandle === undefined) focusAfterOpen = createLink ?? null;
      createLink?.addEventListener("click", (event) => {
        if (this.sessions.loginAttempts.current !== attempt) event.preventDefault();
        else this.sessions.loginAttempts.save(attempt);
      });
      if (this.replaceInitialLoginHistoryEntry) {
        createLink?.addEventListener("click", (event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) return;
          event.preventDefault();
          window.location.replace(createUrl.toString());
        });
      }

      if (this.sessions.loginAttempts.current !== attempt) return;
      await this.modal?.open();
      focusAfterOpen?.focus();
    } else {
      // Node.js environment
      const readline = await import("readline").catch((e) => {
        throw new Error(
          "Unrecognized environment: neither window nor readline",
        );
      });

      console.log(
        "If you do not already have a Graffiti handle, you can create one here:",
      );
      console.log(this.identityCreatorEndpoint);
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      const handle: string | undefined = await new Promise((resolve) => {
        rl.question(
          `Please enter your handle${proposedHandle ? ` (default: ${proposedHandle})` : ""}: `,
          (input) => {
            rl.close();
            resolve(input || proposedHandle);
          },
        );
      });

      if (!handle) {
        throw new Error("No handle provided");
      }

      // Convert the handle to an actor
      const actor = await this.handleToActor(handle);

      await this.sessions.login(actor, attempt);
    }
  }

  protected async loginWithoutHandle(attempt: LoginAttempt) {
    const template = await this.modal?.displayTemplate("graffiti-login-provider");
    if (this.sessions.loginAttempts.current !== attempt) return;
    const defaultProvider = new URL("/", this.identityCreatorEndpoint);
    const provider = template?.querySelector("#graffiti-provider") as HTMLInputElement | null;
    if (provider) provider.value = defaultProvider.host;
    provider?.addEventListener("focus", () => provider.select());

    template
      ?.querySelector("#graffiti-login-provider-form")
      ?.addEventListener("submit", (event) => {
        event.preventDefault();
        try {
          if (this.sessions.loginAttempts.current !== attempt) return;
          const domain = provider?.value.trim() ?? "";
          const origin = domain === defaultProvider.host
            ? defaultProvider
            : new URL(`https://${domain}`);
          if (
            !origin.hostname || origin.username || origin.password ||
            origin.pathname !== "/" || origin.search || origin.hash
          ) throw new Error("Invalid provider domain");

          const url = new URL("/forgot-handle", origin);
          url.searchParams.set("redirect_uri", this.sessions.loginAttempts.returnUrl(attempt));
          this.sessions.loginAttempts.save(attempt);
          if (this.replaceInitialLoginHistoryEntry) {
            window.location.replace(url.toString());
          } else {
            window.location.assign(url.toString());
          }
        } catch {
          alert("Enter a valid provider domain.");
        }
      });

    template
      ?.querySelector("#graffiti-login-provider-back")
      ?.addEventListener("click", (event) => {
        event.preventDefault();
        void this.showLogin(attempt, "");
      });

    if (this.sessions.loginAttempts.current !== attempt) return;
    await this.modal?.open();
    provider?.focus();
  }

  protected rememberHandleInBrowserStorage(handle: string) {
    if (typeof window === "undefined") return;

    try {
      window.localStorage.setItem(LOCAL_STORAGE_REMEMBERED_HANDLE_KEY, handle);
    } catch (error) {
      console.error("Failed to remember handle in browser storage:", error);
    }
  }

  protected getRememberedHandleFromBrowserStorage() {
    if (typeof window === "undefined") return undefined;

    try {
      return (
        window.localStorage.getItem(LOCAL_STORAGE_REMEMBERED_HANDLE_KEY) ??
        undefined
      );
    } catch (error) {
      console.error("Failed to load handle from browser storage:", error);
      return undefined;
    }
  }

  logout: Graffiti["logout"] = async (session, options) => {
    await this.sessions.logout(session.actor, options);
  };

  /** Writes already reach the storage service before resolving. */
  flush: Graffiti["flush"] = async (_url, session) => {
    this.sessions.resolveSession(session);
  };

  post = <Schema extends JSONSchema>(...args: Parameters<typeof Graffiti.prototype.post<Schema>>) =>
    this.postRecord<Schema>(RECORD_KIND_OBJECT, ...args);

  protected async postRecord<Schema extends JSONSchema>(
    kind: RecordKind | undefined,
    ...args: Parameters<typeof Graffiti.prototype.post<Schema>>
  ) {
    const [partialObject, session] = args;
    const resolvedSession = this.sessions.resolveSession(session);

    // Encode the object
    const { object, tags, objectBytes, allowedTickets } =
      await this.objectEncoding.encode<Schema>(partialObject, session.actor, kind);

    // Generate a random key under which to store the object
    // If the object is private, this means no one will be able to
    // fetch the object, even if they know its URL.
    // If the object is public but in some secret channel, the storage
    // location means the object can be moved around or "rotated"
    // without changing its URL.
    const storageBucketKeyBytes = randomBytes();
    const storageBucketKey = await this.stringEncoder.encode(
      STRING_ENCODER_METHOD_BASE64URL,
      storageBucketKeyBytes,
    );

    // Store the object at the random key
    await this.storageBuckets.put(
      resolvedSession.storageBucket.serviceEndpoint,
      storageBucketKey,
      objectBytes,
      resolvedSession.storageBucket.token,
    );

    // Announce the object, its key,
    // and other metadata to appropriate inboxes
    try {
      await this.announceObject(
        object,
        tags,
        allowedTickets,
        storageBucketKey,
        session,
        kind,
      );
    } catch (error) {
      await this.storageBuckets.delete(
        resolvedSession.storageBucket.serviceEndpoint,
        storageBucketKey,
        resolvedSession.storageBucket.token,
      ).catch((rollbackError) => console.error("Could not roll back stored object:", rollbackError));
      throw error;
    }
    return object;
  }

  get = <Schema extends JSONSchema>(...args: Parameters<typeof Graffiti.prototype.get<Schema>>) =>
    this.getRecord<Schema>(RECORD_KIND_OBJECT, ...args);

  protected async getRecord<Schema extends JSONSchema>(
    kind: RecordKind,
    ...args: Parameters<typeof Graffiti.prototype.get<Schema>>
  ) {
    const [url, schema, options] = args;
    const { session, refresh = false } = normalizeGraffitiReadOptions(options);
    let services: { token?: string; serviceEndpoint: string }[];
    let personalInbox: string | undefined;
    const validator = await compileGraffitiObjectSchema(schema);

    if (session) {
      // If logged in, first search one's
      // personal inbox, then any shared inboxes
      const resolvedSession = this.sessions.resolveSession(session);
      personalInbox = resolvedSession.personalInbox.serviceEndpoint;
      services = [
        resolvedSession.personalInbox,
        ...resolvedSession.sharedInboxes,
      ];
    } else {
      // Otherwise, search the default inboxes
      services = this.defaultInboxEndpoints.map((s) => ({
        serviceEndpoint: s,
      }));
    }

    // Search the inboxes for all objects
    // matching the tag, object.url
    const objectUrl = stripGraffitiUrlAddendums(unpackObjectUrl(url));
    const tags = [new TextEncoder().encode(objectUrl)];
    for (const service of services) {
      // Verified objects belong to Graffiti, not to the inbox query cache.
      // A cache miss (including a known deletion) still queries the inbox.
      if (!refresh) {
        const entries = await this.verification.read(objectUrl);
        for (const entry of entries) {
          if (entry.scope !== (session?.actor ?? null) || entry.inbox !== service.serviceEndpoint || entry.status !== "verified") continue;
          const message = await (await this.openMessageStore()).getMessage(entry.inbox, entry.id);
          // Cache eviction is a miss, not evidence that the object was deleted.
          if (!message || await this.digestMessage(message.m) !== entry.digest) continue;
          const metadata = MessageMetadataSchema.parse(dagCborDecode(message.m.m));
          if (metadata[RECORD_KIND_KEY] !== undefined && metadata[RECORD_KIND_KEY] !== kind) continue;
          const object = message.m.o;
          if (!validator(object)) throw new GraffitiErrorSchemaMismatch("Object exists but does not match the supplied schema");
          return structuredClone(object);
        }
      }
      let object: GraffitiObjectBase | undefined = undefined;

      const iterator = this.querySingleEndpoint<{}>(
        service.serviceEndpoint,
        {
          tags,
          objectSchema: {},
        },
        service.token,
        session?.actor,
        { refresh: true, pin: service.serviceEndpoint === personalInbox, session },
      );

      for await (const result of iterator) {
        if ("error" in result) {
          if (!result.pin) throw result.error;
          // A failed pin does not invalidate the read. get() has no retry
          // cursor; a later discovery can attempt the pin again.
          console.warn("Could not pin retrieved inbox messages:", result.error);
          continue;
        }
        if (result.object.url !== objectUrl) continue;
        if (result.kind !== undefined && result.kind !== kind) continue;
        if (result.tombstone) {
          object = undefined;
        } else {
          object = result.object;
        }
      }

      if (object) {
        if (!validator(object)) {
          throw new GraffitiErrorSchemaMismatch(
            "Object exists but does not match the supplied schema",
          );
        }

        return structuredClone(object);
      }
    }

    throw new GraffitiErrorNotFound("Object not found");
  }

  delete: Graffiti["delete"] = (...args) => this.deleteRecord(RECORD_KIND_OBJECT, ...args);

  protected async deleteRecord(kind: RecordKind, ...[url, session]: Parameters<Graffiti["delete"]>) {
    const resolvedSession = this.sessions.resolveSession(session);

    const objectUrl = stripGraffitiUrlAddendums(unpackObjectUrl(url));

    const { actor } = decodeObjectUrl(objectUrl);
    if (actor !== session.actor) {
      throw new GraffitiErrorForbidden("Cannot delete someone else's actor");
    }

    // Look in one's personal inbox for the object
    const iterator = this.querySingleEndpoint<{}>(
      resolvedSession.personalInbox.serviceEndpoint,
      {
        tags: [new TextEncoder().encode(objectUrl)],
        objectSchema: {},
      },
      resolvedSession.personalInbox.token,
      session.actor,
    );
    let existing: SingleEndpointQueryResult<{}> | undefined;
    for await (const result of iterator) {
      if ("error" in result) throw result.error;
      if (result.object.url !== objectUrl) continue;
      if (result.kind !== undefined && result.kind !== kind) continue;
      if (result.tombstone) {
        existing = undefined;
      } else {
        existing = result;
      }
    }
    if (!existing) {
      throw new GraffitiErrorNotFound(`Object ${objectUrl} not found`);
    }
    const {
      object,
      storageBucketKey,
      tags,
      allowedTickets,
    } = existing;

    const sharedRoutes = existing.channelMask
      ? [new TextEncoder().encode(objectUrl), ...await Promise.all(object.channels.map(c => channelLookupTag(c)))]
      : tags;
    if (!Array.isArray(object.allowed)) {
      // Learn shared originals through validation while the bytes still exist,
      // before removing any pins.
      for (const inbox of resolvedSession.sharedInboxes) {
        try {
          for await (const item of this.querySingleEndpoint<{}>(inbox.serviceEndpoint,
            { tags: sharedRoutes, objectSchema: {} }, inbox.token, session.actor)) {
            if ("error" in item) throw item.error;
          }
        } catch (error) { console.warn("Could not locate shared announcements for cleanup:", error); }
      }
    }

    // Delete the object from the actor's own storage bucket
    await this.storageBuckets.delete(
      resolvedSession.storageBucket.serviceEndpoint,
      storageBucketKey,
      resolvedSession.storageBucket.token,
    );

    await this.verification.deleted(object.url, storageBucketKey);
    try { await this.unpinDeletedAnnouncements(object.url, session); }
    catch (error) { console.warn("Could not unpin deleted announcements:", error); }

    // Announce the deletion to all inboxes
    await this.announceObject(
      object,
      sharedRoutes,
      allowedTickets,
      storageBucketKey,
      session,
      existing.kind,
      true,
      !existing.channelMask,
    );

    return object;
  }

  postMedia: Graffiti["postMedia"] = async (...args) => {
    const [media, session] = args;

    const type = media.data.type;

    const resolvedSession = this.sessions.resolveSession(session);

    // Generate a random storage key
    const keyBytes = randomBytes();
    const key = await this.stringEncoder.encode(
      STRING_ENCODER_METHOD_BASE64URL,
      keyBytes,
    );

    // Store the media at that key
    await this.storageBuckets.put(
      resolvedSession.storageBucket.serviceEndpoint,
      key,
      new Uint8Array(await media.data.arrayBuffer()),
      resolvedSession.storageBucket.token,
    );

    // Store the descriptor as media, outside the ordinary object API.
    try {
      const { url } = await this.postRecord<typeof MEDIA_OBJECT_SCHEMA>(
        RECORD_KIND_MEDIA,
        {
          value: {
            key,
            type,
            size: media.data.size,
          },
          channels: [],
          allowed: media.allowed,
        },
        session,
      );
      return url;
    } catch (error) {
      await this.storageBuckets.delete(
        resolvedSession.storageBucket.serviceEndpoint,
        key,
        resolvedSession.storageBucket.token,
      ).catch((rollbackError) => console.error("Could not roll back stored media:", rollbackError));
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

    const object = await this.getRecord<typeof MEDIA_OBJECT_SCHEMA>(
      RECORD_KIND_MEDIA,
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
        throw new GraffitiErrorNotAcceptable(
          `Unacceptable media type, ${type}`,
        );
      }
    }

    // Get the actor's storage bucket endpoint
    const actorDocument = await this.dids.resolve(object.actor);
    const storageBucketService = actorDocument?.service?.find(
      (service) =>
        service.id === DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET &&
        service.type === DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET,
    );
    if (!storageBucketService) {
      throw new GraffitiErrorNotFound(
        `Actor ${object.actor} has no storage bucket service`,
      );
    }
    if (typeof storageBucketService.serviceEndpoint !== "string") {
      throw new GraffitiErrorNotFound(
        `Actor ${object.actor} does not have a valid storage bucket endpoint`,
      );
    }
    const storageBucketEndpoint = storageBucketService.serviceEndpoint;

    const data = await this.storageBuckets.get(
      storageBucketEndpoint,
      key,
      { maxBytes: size, cache: refresh ? "no-cache" : "default" },
    );

    const blob = new Blob([data.slice()], { type });

    return {
      data: blob,
      actor: object.actor,
      allowed: object.allowed,
    };
  };

  deleteMedia: Graffiti["deleteMedia"] = async (...args) => {
    const [mediaUrl, session] = args;

    const resolvedSession = this.sessions.resolveSession(session);

    const result = await this.deleteRecord(RECORD_KIND_MEDIA, mediaUrl, session);

    if (!("key" in result.value && typeof result.value.key === "string"))
      throw new Error(
        "Deleted object was not media: " + JSON.stringify(result, null, 2),
      );

    await this.storageBuckets.delete(
      resolvedSession.storageBucket.serviceEndpoint,
      result.value.key,
      resolvedSession.storageBucket.token,
    );
  };

  async *discoverMeta<Schema extends JSONSchema>(
    channels: string[],
    schema: Schema,
    cursors: {
      [endpoint: string]: string;
    },
    session?: GraffitiSession | null,
    refresh = true,
    hints: PendingHint[] = [],
    cursorScope?: string | null,
  ): GraffitiObjectStream<Schema> {
    const lastTombstoneState = new Map<string, boolean>();
    const scan = newScan(session?.actor, hints);
    scan.session = session ?? undefined;

    let allInboxes: { serviceEndpoint: string; token?: string }[];
    let personalInbox: string | undefined;
    if (session) {
      const resolvedSession = this.sessions.resolveSession(session);
      personalInbox = resolvedSession.personalInbox.serviceEndpoint;
      allInboxes = [
        resolvedSession.personalInbox,
        ...resolvedSession.sharedInboxes,
      ];
    } else {
      allInboxes = this.defaultInboxEndpoints.map((e) => ({
        serviceEndpoint: e,
      }));
    }

    // Make sure all cursors are represented by an inbox
    for (const endpoint in cursors) {
      if (!allInboxes.some((i) => i.serviceEndpoint === endpoint)) {
        throw new GraffitiErrorForbidden(
          "Cursor does not match actor's inboxes",
        );
      }
    }

    if (cursorScope !== undefined && cursorScope !== scan.recipient) {
      throw new GraffitiErrorCursorExpired("Discovery reader changed");
    }

    channels = [...new Set(channels)];
    // Historical messages were indexed by the same Ed25519 tag everywhere.
    const legacyTags = await Promise.all(
      channels.map((c) =>
        this.channelAttestations.register(
          CHANNEL_ATTESTATION_METHOD_SHA256_ED25519,
          c,
        ),
      ),
    );

    const sharedTags = await Promise.all(channels.map(c => channelLookupTag(c)));
    const personalTags = session
      ? await Promise.all(channels.map(c => channelLookupTag(c, session.actor)))
      : [];

    const matches = await compileGraffitiObjectSchema<Schema>(schema);
    let inboxSchema: JSONSchema = schema;
    if (needsVisibleProjection(schema)) {
      // Keep any independently required value/actor/URL predicates when the
      // same schema also asks about visible channels. References can depend
      // on the original schema document, so leave those for final validation.
      const stable = typeof schema === "object" && schema.properties
        ? Object.fromEntries(Object.entries(schema.properties).filter(([name]) => ["value", "actor", "url"].includes(name)))
        : {};
      inboxSchema = Object.keys(stable).length && !/"\$(ref|dynamicRef|recursiveRef)"/.test(JSON.stringify(stable))
        ? { properties: stable } : true;
    }
    const iterators: SingleEndpointQueryIterator<JSONSchema>[] = allInboxes.map(
      (i) => {
        const cursor = cursors[i.serviceEndpoint];
        return this.querySingleEndpoint<JSONSchema>(
          i.serviceEndpoint,
          cursor
            ? {
                cursor,
                objectSchema: inboxSchema,
              }
            : {
                tags: [...(i.serviceEndpoint === personalInbox ? personalTags : sharedTags), ...legacyTags],
                objectSchema: inboxSchema,
              },
          i.token,
          session?.actor,
          { refresh, pin: i.serviceEndpoint === personalInbox, scan },
        );
      },
    );

    const visibleObject: DiscoveryProjection = async (object, receivedTags, channelMask) => {
      // The inbox controls its routing tags. For new records, derive membership
      // only from commitments authenticated against the author's storage.
      const matchedChannels = channelMask
        ? await matchChannels(channelMask, object.actor, channels)
        : channels.filter((_, index) => receivedTags.some(receivedTag =>
            legacyTags[index].length === receivedTag.length &&
            legacyTags[index].every((byte, i) => byte === receivedTag[i])));
      if (!matchedChannels.length) return;
      // An author's personal copy carries the complete authenticated list.
      if (object.actor === session?.actor && object.channels.length) return object;
      return maskGraffitiObject(
        { ...object, channels: matchedChannels },
        matchedChannels,
        session?.actor,
      );
    };
    const render = async (item: SingleEndpointQueryResult<JSONSchema>, origin: string): Promise<GraffitiObjectStreamError | GraffitiObjectStreamEntry<Schema> | GraffitiObjectStreamTombstone | undefined> => {
      if (item.kind === RECORD_KIND_MEDIA) return;
      const { object, tombstone } = item;
      const maskedObject = await visibleObject(object, item.tags, item.channelMask);
      if (!maskedObject) return { error: new Error("Inbox returned object without matching channels"), origin };
      if (!matches(maskedObject)) return;
      // The same inbox item can arrive through multiple inboxes.
      const deleted = tombstone === true;
      if (lastTombstoneState.get(object.url) === deleted) return;
      lastTombstoneState.set(object.url, deleted);
      return deleted
        ? { tombstone: true, object: maskedObject }
        : { object: maskedObject };
    };

    const indexedIteratorNexts = iterators.map<
      Promise<IndexedSingleEndpointQueryResult<JSONSchema>>
    >((it, index) => indexedSingleEndpointQueryNext<JSONSchema>(it, index));
    let active = indexedIteratorNexts.length;

    try {
      while (active > 0) {
        const next: IndexedSingleEndpointQueryResult<JSONSchema> =
          await Promise.race<any>(indexedIteratorNexts);
        if (next.error !== undefined) {
          if (
            next.error instanceof GraffitiErrorCursorExpired ||
            next.error instanceof GraffitiErrorInvalidSchema
          ) throw next.error;
          // Remove it from the race
          indexedIteratorNexts[next.index] = new Promise(() => {});
          active--;
          yield {
            error: next.error,
            origin: allInboxes[next.index].serviceEndpoint,
          };
          this.tryLogoutIfUnauthorized(next.error, session);
        } else if (next.result.done) {
          const inbox = allInboxes[next.index];
          cursors[inbox.serviceEndpoint] = next.result.value;
          // Remove it from the race
          indexedIteratorNexts[next.index] = new Promise(() => {});
          active--;
        } else {
          // Re-arm the iterator
          indexedIteratorNexts[next.index] =
            indexedSingleEndpointQueryNext<JSONSchema>(
              iterators[next.index],
              next.index,
            );
          const item = next.result.value;
          if ("error" in item) {
            // An object failure does not remove this inbox from the stream.
            yield { error: item.error, origin: allInboxes[next.index].serviceEndpoint };
            continue;
          }
          const visible = await render(item, allInboxes[next.index].serviceEndpoint);
          if (visible) yield visible;
        }
      }
      for await (const { item, origin } of this.checkDeletionHints<Schema>(scan, schema, visibleObject)) {
        if ("error" in item) yield { error: item.error, origin };
        else {
          const visible = await render(item, origin);
          if (visible) yield visible;
        }
      }
    } catch (e) {
      this.tryLogoutIfUnauthorized(e, session);
      throw e;
    } finally {
      await Promise.all(
        iterators.map<Promise<void>>(async (it) => {
          await it.return("");
        }),
      );
    }

    return {
      cursor: JSON.stringify({
        protocol: 6,
        scope: scan.recipient,
        hints: [...scan.pendingHints.values()],
        channels,
        cursors,
        schema,
      } satisfies infer_<typeof CursorSchema>),
    };
  }

  discover: Graffiti["discover"] = (...args) => {
    const [channels, schema, options] = args;
    const { session, refresh = true } = normalizeGraffitiReadOptions(options);
    return this.discoverMeta<(typeof args)[1]>(channels, schema, {}, session, refresh);
  };

  // @ts-ignore
  continueDiscover: Graffiti["continueDiscover"] = (...args) => {
    const [cursor, options] = args;
    const { session, refresh = true } = normalizeGraffitiReadOptions(options);
    // Extract the channels from the cursor
    let channels: string[];
    let cursors: { [endpoint: string]: string };
    let schema: JSONSchema;
    let hints: PendingHint[];
    let scope: string | null;
    try {
      const json = JSON.parse(cursor);
      const parsed = CursorSchema.parse(json);
      channels = parsed.channels;
      cursors = parsed.cursors;
      schema = parsed.schema;
      hints = parsed.hints;
      scope = parsed.scope;
    } catch (error) {
      return (async function* () {
        throw new GraffitiErrorCursorExpired("Invalid cursor");
      })();
    }
    return this.discoverMeta<JSONSchema>(channels, schema, cursors, session, refresh, hints, scope);
  };

  protected tryLogoutIfUnauthorized(
    e: unknown,
    session?: GraffitiSession | null,
  ) {
    if (e instanceof GraffitiErrorUnauthorized && session) {
      this.sessions.forget(session.actor);
    }
  }

  async announceObject(
    object: GraffitiObjectBase,
    tags: Uint8Array[],
    allowedTickets: Uint8Array[] | undefined,
    storageBucketKey: string,
    session: GraffitiSession,
    kind?: RecordKind,
    deleted = false,
    legacy = false,
  ): Promise<void> {
    const resolvedSession = this.sessions.resolveSession(session);

    const metadataBase: MessageMetadataBase = {
      // Retain kind for cached reads and tombstones after the record is gone.
      // Initial validation checks it against the stored record's kind.
      ...(kind === undefined ? {} : { [RECORD_KIND_KEY]: kind }),
      [MESSAGE_DATA_STORAGE_BUCKET_KEY]: storageBucketKey,
    };

    const urlTag = new TextEncoder().encode(object.url);
    const personalTags = async (recipient: string) => legacy ? tags :
      [urlTag, ...await Promise.all(object.channels.map(c => channelLookupTag(c, recipient)))];
    const toPin: { endpoint: string; token: string; id: string }[] = [];
    const allowed = object.allowed;
    if (Array.isArray(allowed)) {
      if (!allowedTickets || allowedTickets.length !== allowed.length) {
        throw new Error(
          "If allowed actors are specified, there must be a corresponding ticket for each allowed actor",
        );
      }

      // Send the object to each allowed recipient's personal inbox
      const results = await Promise.allSettled(
        allowed.map(async (recipient, recipientIndex) => {
          // The author receives the complete announcement with all tickets below.
          if (recipient === session.actor) return;

          // Mask the object to not include any channels
          // and only include the recipient actor on the allowed list
          const copy = JSON.parse(JSON.stringify(object)) as GraffitiObjectBase;
          const masked = maskGraffitiObject(copy, [], recipient);

          // Get the recipient's inbox
          const actorDocument = await this.dids.resolve(recipient);
          const personalInbox = actorDocument.service?.find(
            (service) =>
              service.type === DID_SERVICE_TYPE_GRAFFITI_INBOX &&
              service.id === DID_SERVICE_ID_GRAFFITI_PERSONAL_INBOX,
          );
          if (!personalInbox) {
            throw new Error(
              `Recipient ${recipient} does not have a personal inbox`,
            );
          }
          if (typeof personalInbox.serviceEndpoint !== "string") {
            throw new Error(
              `Recipient ${recipient} does not have a valid personal inbox endpoint`,
            );
          }

          // Announce to the inbox
          const privateMetadata: MessageMetadata = {
            ...metadataBase,
            [MESSAGE_DATA_ALLOWED_TICKET_KEY]: allowedTickets[recipientIndex],
          };
          await this.inboxes.send(
            personalInbox.serviceEndpoint,
            {
              [MESSAGE_TAGS_KEY]: await personalTags(recipient),
              [MESSAGE_OBJECT_KEY]: masked,
              [MESSAGE_METADATA_KEY]: dagCborEncode(deleted ? { d: true } : privateMetadata),
            },
          );

        }),
      );

      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") {
          const recipient = allowed[index];
          console.error("Error sending to recipient:", recipient);
          console.error(result.reason);
        }
      }
    } else {
      // Mask the object to not include any channels
      // and only include the recipient actor on the allowed list
      const copy = JSON.parse(JSON.stringify(object)) as GraffitiObjectBase;
      const masked = maskGraffitiObject(copy, []);

      // Send the object to each shared inbox
      const sharedInboxes = resolvedSession.sharedInboxes;
      // A reader querying one channel must not receive other channels' routing
      // capabilities. A distinct URL announcement also serves get().
      const routes = legacy ? [tags] : tags.map(tag => [tag]);
      const results = await Promise.allSettled(sharedInboxes.flatMap(inbox =>
        routes.map(async route => {
          const messageId = await this.inboxes.send(inbox.serviceEndpoint, {
            [MESSAGE_TAGS_KEY]: route,
            [MESSAGE_OBJECT_KEY]: masked,
            [MESSAGE_METADATA_KEY]: dagCborEncode(deleted ? { d: true } : metadataBase),
          });
          toPin.push({ endpoint: inbox.serviceEndpoint, token: inbox.token, id: messageId });
        })
      ));

      // Publication requires every shared announcement. Recipient deliveries
      // and deletion announcements retain their existing best-effort behavior.
      const failed = results.find((result) => result.status === "rejected");
      if (!deleted && failed?.status === "rejected") {
        throw failed.reason;
      }
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") {
          const inbox = sharedInboxes[Math.floor(index / routes.length)];
          console.error("Error sending to inbox:", inbox);
          console.error(result.reason);
        }
      }
    }

    // Send the complete object to my own personal inbox
    // along with its key and allowed tickets
    const selfMetadata: MessageMetadata = {
      ...metadataBase,
      ...(allowedTickets
        ? {
            [MESSAGE_DATA_ALLOWED_TICKETS_KEY]: allowedTickets,
          }
        : {}),
    };
    const personalMessageId = await this.inboxes.send(resolvedSession.personalInbox.serviceEndpoint, {
      [MESSAGE_TAGS_KEY]: await personalTags(object.actor),
      [MESSAGE_OBJECT_KEY]: object,
      [MESSAGE_METADATA_KEY]: dagCborEncode(deleted ? { d: true } : selfMetadata),
    });
    if (deleted) return;

    toPin.push({
      endpoint: resolvedSession.personalInbox.serviceEndpoint,
      token: resolvedSession.personalInbox.token,
      id: personalMessageId,
    });
    // All required sends have succeeded. Settle every pin before rollback so
    // another destination cannot finish pinning after its cleanup has run.
    const results = await Promise.allSettled(toPin.map(({ endpoint, token, id }) =>
      this.inboxes.pin(endpoint, [id], token)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      // Include failed requests: a lost response may still have created a pin.
      await Promise.allSettled(toPin.map(({ endpoint, token, id }) =>
        this.inboxes.unpin(endpoint, [id], token)));
      throw failed.reason;
    }
  }

  protected async *querySingleEndpoint<Schema extends JSONSchema>(
    inboxEndpoint: string,
    queryArguments:
      | {
          tags: Uint8Array[];
          objectSchema: Schema;
        }
      | {
          cursor: string;
          objectSchema: Schema;
        },
    inboxToken?: string | null,
    recipient?: string | null,
    options?: InboxReadOptions & { pin?: boolean; scan?: DiscoveryScan; session?: GraffitiSession | null },
  ): SingleEndpointQueryIterator<Schema> {
    const { pin, session, scan = newScan(recipient), ...readOptions } = options ?? {};
    if (session) scan.session = session;
    // The caller identifies its personal inbox from the session. A token alone
    // is insufficient: shared inboxes can use the same credentials.
    const personalToken = pin && recipient ? inboxToken : undefined;
    let pending = new Map<string, infer_<typeof PendingMessageSchema>>();
    let retryMessages: InboxMessage<Schema>[] = [];
    let deferred = false;
    if ("cursor" in queryArguments) {
      let checkpoint: infer_<typeof SingleEndpointCursorSchema>;
      try {
        checkpoint = SingleEndpointCursorSchema.parse(JSON.parse(queryArguments.cursor));
      } catch {
        throw new GraffitiErrorCursorExpired("Invalid discovery checkpoint");
      }
      if (checkpoint.scope !== (recipient ?? null)) throw new GraffitiErrorCursorExpired("Discovery reader changed");
      queryArguments = { ...queryArguments, cursor: checkpoint.cursor };
      pending = new Map(checkpoint.pending
        .filter(retry => !retry.pin || personalToken)
        .map(retry => [retry.id, retry]));
      // Eligibility is checked once per poll. Never sleep or retry twice in
      // this stream. Oldest due operations go first so failures cannot starve others.
      const now = Date.now();
      const due = [...pending.values()]
        .filter((retry) => retry.retryAt <= now)
        .sort((a, b) => a.retryAt - b.retryAt)
        .slice(0, MAX_RETRIES_PER_POLL);
      deferred = due.length < pending.size;
      if (due.length) {
        const messages = await Promise.all(due.map(async retry => {
          const entry = (await this.verification.read(retry.url)).find(entry =>
            entry.scope === (recipient ?? null) && entry.inbox === inboxEndpoint && entry.id === retry.id);
          if (!entry) throw new GraffitiErrorCursorExpired("Pending announcement is no longer cached");
          const message = await (await this.openMessageStore()).getMessage(entry.inbox, entry.id);
          if (!message || message.m.o.url !== retry.url || await this.digestMessage(message.m) !== entry.digest) {
            throw new GraffitiErrorCursorExpired("Pending announcement is no longer cached");
          }
          return message;
        }));
        const matches = await compileGraffitiObjectSchema<Schema>(queryArguments.objectSchema);
        retryMessages = messages.map((message) => {
          const object = message.m.o;
          if (!matches(object)) throw new GraffitiErrorCursorExpired("Cached message no longer matches discovery");
          return { ...message, m: { ...message.m, o: object } };
        });
      }
    }

    const postpone = (id: string, url: string, pin = false) => {
      const previous = pending.get(id);
      const delay = Math.min(previous?.delay && !!previous.pin === pin ? previous.delay * 2 : INITIAL_RETRY_MS, MAX_RETRY_MS);
      pending.set(id, { id, url, delay, retryAt: Date.now() + delay, ...(pin ? { pin: true } : {}) });
    };
    const toPin = new Map<string, string>();
    let pinFailed = false;
    const flushPins = async (): Promise<SingleEndpointQueryError | undefined> => {
      if (!personalToken || !toPin.size) return;
      const batch = new Map(toPin);
      toPin.clear(); // A failed batch must not be attempted again in finally.
      if (pinFailed) {
        // Avoid another timeout in this discovery. Deferral is not a failed
        // attempt: preserve existing backoff, or start unattempted pins at zero.
        for (const [id, url] of batch) {
          if (!pending.get(id)?.pin) {
            pending.set(id, { id, url, pin: true, delay: 0, retryAt: Date.now() + INITIAL_RETRY_MS });
          }
        }
        return;
      }
      const pinBatch = async (ids: string[]): Promise<void> => {
        try {
          await this.inboxes.pin(inboxEndpoint, ids, personalToken);
        } catch (error) {
          if (!(error instanceof GraffitiErrorNotFound)) throw error;
          // A vanished index entry must not poison its healthy batch peers.
          // Split only on 404; any transport failure still stops this poll.
          if (ids.length > 1) {
            const middle = Math.floor(ids.length / 2);
            await pinBatch(ids.slice(0, middle));
            await pinBatch(ids.slice(middle));
            return;
          }
          // The entry is gone, not necessarily the object. Retire only its pin.
        }
        // A delivered object can be deleted while its pin is queued or in
        // flight. Recheck after the request so a late pin cannot undo cleanup.
        const deleted = new Map<string, string>();
        await Promise.all(ids.map(async id => {
          const url = batch.get(id);
          if (!url) return;
          const entries = await this.verification.read(url);
          if (entries.some(entry => entry.scope === recipient &&
            entry.inbox === inboxEndpoint && entry.id === id && entry.status === "deleted")) {
            deleted.set(id, url);
          }
        }));
        if (deleted.size) {
          await this.inboxes.unpin(inboxEndpoint, [...deleted.keys()], personalToken);
          for (const url of deleted.values()) addHint(scan, url, inboxEndpoint);
        }
        for (const id of ids) {
          pending.delete(id);
          batch.delete(id);
        }
      };
      try {
        await pinBatch([...batch.keys()]);
      } catch (cause) {
        pinFailed = true;
        for (const [id, url] of batch) postpone(id, url, true);
        return { error: new Error("Could not pin validated inbox messages", { cause }), retryable: true, pin: true };
      }
    };

    const iterator: MessageStream<Schema> =
      "tags" in queryArguments
        ? this.inboxHistory.query<Schema>(
            inboxEndpoint,
            queryArguments.tags,
            queryArguments.objectSchema,
            inboxToken,
            readOptions,
          )
        : this.inboxHistory.continueQuery<Schema>(
            inboxEndpoint,
            queryArguments.cursor,
            inboxToken,
            readOptions,
          );
    const inFlight: Promise<
      | { id: string; url: string; pinRetry: boolean; pinnedByMe: boolean; result: SingleEndpointQueryItem<Schema> | void }
      | { error: unknown }
    >[] = [];
    let doneValue: string | null = null;

    try {
      while (true) {
        // Fill up the in-flight queue of queries up to the concurrency limit
        while (doneValue === null && inFlight.length < CONCURRENCY) {
          // Graffiti supplies due cached reads before the ordinary continuation.
          const retryMessage = retryMessages.shift();
          const itResult: IteratorResult<InboxMessage<Schema>, string> = retryMessage
            ? { done: false, value: retryMessage }
            : await iterator.next();
          if (itResult.done) {
            doneValue = itResult.value;
            break;
          }
          const pinRetry = !!(retryMessage && pending.get(retryMessage.id)?.pin);

          // Capture rejections immediately, even if another read is pending
          // or the caller closes before reaching this result.
          const processPromise = this.processOneMessage<Schema>(
            inboxEndpoint,
            itResult.value,
            recipient,
            scan,
          ).then(
            (result) => ({
              id: itResult.value.id, url: itResult.value.m.o.url,
              pinRetry, pinnedByMe: itResult.value[PINNED_BY_ME_KEY] === true, result,
            }),
            (error: unknown) => ({ error }),
          );

          inFlight.push(processPromise);
        }

        // Process something from the queue
        const nextProcessedPromise = inFlight.shift();

        if (!nextProcessedPromise) {
          if (doneValue !== null) {
            const pinError = await flushPins();
            if (pinError) yield pinError;
            if (!options?.scan) {
              for await (const { item } of this.checkDeletionHints<Schema>(scan, queryArguments.objectSchema)) yield item;
            }
            if (deferred && pending.size) {
              yield { error: new Error("Some object reads or pins are awaiting retry"), retryable: true };
            }
            // Each continuation keeps its own pending IDs. Another consumer's
            // successful retry must not consume this consumer's delivery.
            return JSON.stringify({
              version: 6,
              scope: recipient ?? null,
              cursor: doneValue,
              pending: [...pending.values()],
            } satisfies infer_<typeof SingleEndpointCursorSchema>);
          }

          throw new Error("Process queue empty but no return value");
        }

        const processed = await nextProcessedPromise;
        if ("error" in processed) throw processed.error;
        if (processed.result && "error" in processed.result && processed.result.retryable) {
          postpone(processed.id, processed.url, processed.pinRetry);
        } else if (!processed.result || "error" in processed.result || processed.result.tombstone) {
          pending.delete(processed.id);
          toPin.delete(processed.id);
        }
        if (processed.result) {
          // A cached/verified result may have waited behind another read in
          // this queue while a different stream learned that its key was gone.
          if (!("error" in processed.result) && !processed.result.tombstone) {
            const { object, storageBucketKey } = processed.result;
            if ((await this.verification.read(object.url)).some(entry =>
              entry.storageKey === storageBucketKey && entry.status === "deleted")) {
              pending.delete(processed.id);
              toPin.delete(processed.id);
              addHint(scan, object.url, inboxEndpoint);
              continue;
            }
            if (personalToken && !processed.pinnedByMe) toPin.set(processed.id, processed.url);
            else {
              pending.delete(processed.id);
              toPin.delete(processed.id);
            }
          }
          // Pin retries reuse verification but must not redeliver the object.
          if (!processed.pinRetry || "error" in processed.result || processed.result.tombstone) yield processed.result;
          if (toPin.size >= 100) {
            const pinError = await flushPins();
            if (pinError) yield pinError;
          }
        }
      }
    } finally {
      try {
        await iterator.return("");
      } finally {
        // Early closure still sponsors objects already delivered. Without a
        // returned cursor, a later discovery can safely try these pins again.
        const pinError = await flushPins();
        if (pinError) console.error("Could not pin delivered inbox messages:", pinError.error);
      }
    }
  }

  protected async digestMessage(message: Message<{}>): Promise<string> {
    return this.stringEncoder.encode(STRING_ENCODER_METHOD_BASE64URL,
      await this.contentAddresses.register(CONTENT_ADDRESS_METHOD_SHA256, dagCborEncode(message)));
  }

  protected async processOneMessage<Schema extends JSONSchema>(
    inboxEndpoint: string,
    message: InboxMessage<Schema>,
    recipient?: string | null,
    scan: DiscoveryScan = newScan(recipient),
  ): Promise<SingleEndpointQueryItem<Schema> | void> {
    const messageId = message.id;
    const { o: object, m: metadataBytes, t: receivedTags } = message.m;

    let metadata: MessageMetadata;
    try {
      const decoded = dagCborDecode(metadataBytes);
      // A hint names an object URL; its contents are not deletion evidence.
      if (decoded && typeof decoded === "object" && "d" in decoded && decoded.d === true) {
        addHint(scan, object.url, inboxEndpoint);
        return;
      }
      metadata = MessageMetadataSchema.parse(decoded);
    } catch (error) {
      return { error: new Error("Invalid inbox message metadata", { cause: error }), retryable: false };
    }

    const {
      [MESSAGE_DATA_STORAGE_BUCKET_KEY]: storageBucketKey,
    } = metadata;
    const allowedTickets = MESSAGE_DATA_ALLOWED_TICKETS_KEY in metadata
      ? metadata[MESSAGE_DATA_ALLOWED_TICKETS_KEY] : undefined;
    if (allowedTickets && recipient !== object.actor) {
      return { error: new Error("Only the author can read the complete allowed list"), retryable: false };
    }
    const resultBase: SingleEndpointQueryResult<Schema> = {
      kind: metadata[RECORD_KIND_KEY],
      messageId,
      object,
      storageBucketKey,
      allowedTickets,
      tags: receivedTags,
    };
    const scope = recipient ?? null;
    const digest = await this.digestMessage(message.m);
    const known = await this.verification.read(object.url);
    const cached = known.find(entry => entry.scope === scope && entry.inbox === inboxEndpoint && entry.id === messageId);
    if (cached) {
      // The shared store keeps message bodies immutable; verification is
      // scoped to this reader and the same announcement identity. The digest
      // also protects against an ID being reused after payload eviction.
      if (cached.digest !== digest) {
        return { error: new Error("Inbox changed an existing announcement"), retryable: false };
      }
      if (cached.status === "invalid") return;
      if (cached.status === "deleted") {
        if (cached.verified) addHint(scan, object.url, inboxEndpoint);
        return;
      }
      if (cached.status === "verified") return { ...resultBase, channelMask: cached.channelMask };
    }
    const remember = (status: MessageState["status"]) => this.verification.remember(object.url, {
      scope, inbox: inboxEndpoint, id: messageId, digest, storageKey: storageBucketKey, status,
      ...(resultBase.channelMask && { channelMask: resultBase.channelMask }),
    });
    const retry = async (error: Error): Promise<SingleEndpointQueryItem<Schema> | void> => {
      // InboxHistory has persisted the payload. Save this reader's state
      // before advancing; each consumer still owns its pending deliveries.
      const status = await remember("pending");
      if (status === "verified") {
        const concurrent = (await this.verification.read(object.url)).find(entry =>
          entry.scope === scope && entry.inbox === inboxEndpoint && entry.id === messageId);
        return { ...resultBase, channelMask: concurrent?.channelMask };
      }
      if (status === "deleted") { addHint(scan, object.url, inboxEndpoint); return; }
      if (status === "invalid") return;
      return { error, retryable: true };
    };

    // DID failures are read failures, never evidence that an object is gone.
    let storageBucketEndpoint: string;
    try {
      storageBucketEndpoint = await this.storageEndpoint(object.actor);
    } catch (error) {
      return retry(new Error("Could not resolve object storage bucket", { cause: error }));
    }

    let objectBytes: Uint8Array | undefined;
    try {
      objectBytes = await this.storageBuckets.get(storageBucketEndpoint, storageBucketKey, { maxBytes: MAX_OBJECT_SIZE_BYTES });
    } catch (error) {
      if (!(error instanceof GraffitiErrorNotFound)) {
        return retry(new Error("Could not read object from storage bucket", { cause: error }));
      }
      // A 404 retires this unverified announcement without retrying. It cannot
      // delete another announcement: its claimed actor/key have not been verified.
      await remember("invalid");
      return;
    }

    let validationError: Error | undefined;
    try {
      if (MESSAGE_DATA_ALLOWED_TICKET_KEY in metadata && !recipient) {
        throw new GraffitiErrorForbidden("Recipient is required when allowed ticket is present");
      }
      const privateObjectInfo = allowedTickets
        ? { allowedTickets }
        : MESSAGE_DATA_ALLOWED_TICKET_KEY in metadata
          ? { recipient: recipient ?? "null", allowedTicket: metadata[MESSAGE_DATA_ALLOWED_TICKET_KEY], allowedIndex: metadata[MESSAGE_DATA_ALLOWED_TICKET_INDEX_KEY] }
          : undefined;
      resultBase.channelMask = await this.objectEncoding.validate(object, receivedTags, objectBytes, privateObjectInfo, metadata[RECORD_KIND_KEY]);
    } catch (error) {
      validationError = new Error("Invalid inbox object", { cause: error });
    }
    if (validationError) {
      await remember("invalid");
      return { error: validationError, retryable: false };
    }

    // A deletion observed while this read was in flight wins atomically over
    // its late success, including reads from another Graffiti instance/tab.
    if (await remember("verified") !== "verified") {
      addHint(scan, object.url, inboxEndpoint);
      return;
    }
    return resultBase;
  }

  private async storageEndpoint(actor: string): Promise<string> {
    const document = await this.dids.resolve(actor);
    const service = document.service?.find(service =>
      service.id === DID_SERVICE_ID_GRAFFITI_STORAGE_BUCKET && service.type === DID_SERVICE_TYPE_GRAFFITI_STORAGE_BUCKET);
    if (typeof service?.serviceEndpoint !== "string") throw new Error(`Actor ${actor} has no valid storage bucket endpoint`);
    return service.serviceEndpoint;
  }

  private async unpinDeletedAnnouncements(url: string, session: GraffitiSession): Promise<void> {
    const resolved = this.sessions.resolveSession(session);
    // Recipients sponsor only their personal inbox. Authors may also sponsor
    // their configured shared inboxes; never send credentials to metadata URLs.
    const services = [resolved.personalInbox,
      ...(decodeObjectUrl(url).actor === session.actor ? resolved.sharedInboxes : [])];
    const deleted = (await this.verification.read(url)).filter(entry =>
      entry.scope === session.actor && entry.verified && entry.status === "deleted");
    for (const service of services) {
      const ids = deleted.filter(entry => entry.inbox === service.serviceEndpoint).map(entry => entry.id);
      for (let start = 0; start < ids.length; start += 100) {
        await this.inboxes.unpin(service.serviceEndpoint, ids.slice(start, start + 100), service.token);
      }
    }
  }

  private async *checkDeletionHints<Schema extends JSONSchema>(
    scan: DiscoveryScan, schema: Schema, project?: DiscoveryProjection,
  ): AsyncGenerator<{ item: SingleEndpointQueryItem<Schema>; origin: string }> {
    const matches = await compileGraffitiObjectSchema<Schema>(schema);
    const due = new Set([...scan.pendingHints.values()]
      .filter(hint => hint.retryAt <= Date.now()).sort((a, b) => a.retryAt - b.retryAt)
      .slice(0, MAX_RETRIES_PER_POLL).map(hint => hint.url));
    for (const [url, origin] of scan.hints) {
      const previous = scan.pendingHints.get(url);
      if (previous && !due.has(url)) {
        yield { origin, item: { error: new Error("Some deletion checks are awaiting retry"), retryable: true } };
        continue;
      }
      try {
        const known = (await this.verification.read(url)).filter(entry => entry.scope === scan.recipient);
        let verified = known.filter(entry => entry.verified);
        if (!verified.length) {
          if (previous) throw new GraffitiErrorCursorExpired("Verified announcement is no longer cached");
          scan.pendingHints.delete(url);
          continue;
        }
        const store = await this.openMessageStore();
        const readOriginal = async (entry: MessageState) => {
          const message = await store.getMessage(entry.inbox, entry.id);
          if (!message || await this.digestMessage(message.m) !== entry.digest) {
            throw new GraffitiErrorCursorExpired("Verified announcement is no longer cached");
          }
          const object = project ? await project(message.m.o, message.m.t, entry.channelMask) : message.m.o;
          return { message, object };
        };
        let original = verified[0];
        let copy = await readOriginal(original);
        // An inbox copy can omit the channels authenticated by its stored mask.
        // Compare the same visible object a live discovery would return.
        for (const candidate of verified.slice(1)) {
          if (copy.object && matches(copy.object)) break;
          original = candidate;
          copy = await readOriginal(original);
        }
        const { message, object } = copy;
        let endpoint: Promise<string> | undefined;
        const checks = await Promise.all([...new Set(verified.map(entry => entry.storageKey))].map(async key => {
          if (verified.filter(entry => entry.storageKey === key).every(entry => entry.status === "deleted")) return true;
          try {
            endpoint ??= this.storageEndpoint(message.m.o.actor);
            await this.storageBuckets.get(await endpoint, key, { maxBytes: MAX_OBJECT_SIZE_BYTES });
            return false;
          } catch (error) {
            if (!(error instanceof GraffitiErrorNotFound)) throw error;
            await this.verification.deleted(url, key);
            return true;
          }
        }));
        // Recheck after I/O: another discovery may have verified a rotated key.
        verified = (await this.verification.read(url)).filter(entry => entry.scope === scan.recipient && entry.verified);
        const deleted = checks.every(Boolean) && verified.every(entry => entry.status === "deleted");
        if (deleted && object && matches(object)) {
          const metadata = MessageMetadataSchema.parse(dagCborDecode(message.m.m));
          yield { origin, item: {
            object, messageId: original.id, storageBucketKey: original.storageKey, tags: message.m.t, channelMask: original.channelMask,
            allowedTickets: "s" in metadata ? metadata.s : undefined,
            kind: metadata[RECORD_KIND_KEY], tombstone: true,
          } };
        }
        // A cleanup failure is retryable, but does not retract the tombstone.
        if (scan.session) {
          try { await this.unpinDeletedAnnouncements(url, scan.session); }
          catch (cause) {
            scan.pendingHints.set(url, { url, origin, ...nextRetry(previous) });
            yield { origin, item: { error: new Error("Could not unpin deleted announcements", { cause }), retryable: true, pin: true } };
            continue;
          }
        }
        scan.pendingHints.delete(url);
      } catch (cause) {
        if (cause instanceof GraffitiErrorCursorExpired) throw cause;
        scan.pendingHints.set(url, { url, origin, ...nextRetry(previous) });
        yield { origin, item: { error: new Error("Could not check deletion hint", { cause }), retryable: true } };
      }
    }
  }

}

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

const PendingHintSchema = strictObject({
  url: string(),
  origin: url(),
  delay: int().check(nonnegative()),
  retryAt: int().check(nonnegative()),
});
type PendingHint = infer_<typeof PendingHintSchema>;
const CursorSchema = strictObject({
  // Earlier checkpoints subscribe only to the pre-commitment routing tags.
  protocol: literal(6),
  scope: nullable(string()),
  hints: array(PendingHintSchema),
  cursors: record(url(), string()),
  channels: array(string()),
  schema: union([looseObject({}), boolean()]),
});

const PendingMessageSchema = strictObject({
  id: string(),
  url: string(),
  // Zero means the pin was deferred before its first attempt.
  delay: int().check(nonnegative()),
  retryAt: int().check(nonnegative()),
  // A pin retry must not redeliver an object the caller already received.
  pin: optional(literal(true)),
});
const SingleEndpointCursorSchema = strictObject({
  version: literal(6),
  scope: nullable(string()),
  cursor: string(),
  pending: array(PendingMessageSchema),
});

type DiscoveryProjection = (object: GraffitiObjectBase, tags: Uint8Array[], mask?: ChannelMask) =>
  Promise<GraffitiObjectBase | undefined>;

// An inbox can filter stable fields such as value or actor directly. Its
// stored channel list can be empty even when the reader knows a signed channel.
// For predicates that can inspect the projected fields, apply the full schema
// after verification so the inbox does not discard a matching original or hint.
function needsVisibleProjection(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  return Object.entries(schema).some(([keyword, value]) => {
    if (keyword === "properties") return !!value && typeof value === "object" && ("channels" in value || "allowed" in value);
    if (["allOf", "anyOf", "oneOf"].includes(keyword)) return Array.isArray(value) && value.some(needsVisibleProjection);
    if (["not", "if", "then", "else"].includes(keyword)) return needsVisibleProjection(value);
    return !["type", "required", "minProperties", "maxProperties", "$schema", "$comment", "title", "description", "default", "examples"].includes(keyword);
  });
}

interface SingleEndpointQueryResult<Schema extends JSONSchema> {
  channelMask?: ChannelMask;
  kind?: RecordKind;
  messageId: string;
  object: GraffitiObject<Schema>;
  storageBucketKey: string;
  tags: Uint8Array[];
  allowedTickets: Uint8Array[] | undefined;
  tombstone?: boolean;
}
interface SingleEndpointQueryError {
  error: Error;
  // Temporary failures need another poll; proven invalid content does not.
  retryable: boolean;
  // Pin maintenance failures do not invalidate a successful get().
  pin?: true;
}
type SingleEndpointQueryItem<Schema extends JSONSchema> =
  | SingleEndpointQueryResult<Schema>
  | SingleEndpointQueryError;
interface SingleEndpointQueryIterator<
  Schema extends JSONSchema,
> extends AsyncGenerator<SingleEndpointQueryItem<Schema>, string> {}
type IndexedSingleEndpointQueryResult<Schema extends JSONSchema> =
  | {
      index: number;
      error?: undefined;
      result: IteratorResult<SingleEndpointQueryItem<Schema>, string>;
    }
  | {
      index: number;
      error: Error;
      result?: undefined;
    };

async function indexedSingleEndpointQueryNext<Schema extends JSONSchema>(
  it: SingleEndpointQueryIterator<Schema>,
  index: number,
): Promise<IndexedSingleEndpointQueryResult<Schema>> {
  try {
    return {
      index: index,
      result: await it.next(),
    };
  } catch (e) {
    // Capture even fatal errors here: a prefetched next() can finish while the
    // caller is paused at a yield. The consumer propagates fatal errors when
    // resumed, without leaving a rejected promise unhandled in the meantime.
    return {
      index,
      error: e instanceof Error ? e : new Error(String(e)),
    };
  }
}

interface DiscoveryScan {
  session?: GraffitiSession;
  recipient: string | null;
  hints: Map<string, string>;
  pendingHints: Map<string, PendingHint>;
}
function newScan(recipient?: string | null, pending: PendingHint[] = []): DiscoveryScan {
  return { recipient: recipient ?? null,
    hints: new Map(pending.map(hint => [hint.url, hint.origin])),
    pendingHints: new Map(pending.map(hint => [hint.url, hint])) };
}
function addHint(scan: DiscoveryScan, url: string, origin: string) {
  if (!scan.hints.has(url)) scan.hints.set(url, origin);
}
function nextRetry(previous?: { delay: number }) {
  const delay = Math.min(previous ? previous.delay * 2 : INITIAL_RETRY_MS, MAX_RETRY_MS);
  return { delay, retryAt: Date.now() + delay };
}
