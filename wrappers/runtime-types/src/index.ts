import { normalizeGraffitiReadOptions } from "@graffiti-garden/api/utilities";
import type { Graffiti } from "@graffiti-garden/api";
import {
  looseObject,
  array,
  boolean,
  literal,
  string,
  url,
  union,
  instanceof as instanceof_,
  int,
  tuple,
  nullable,
  optional,
  nonnegative,
  extend,
} from "zod/mini";

export const GraffitiPostObjectSchema = looseObject({
  value: looseObject({}),
  channels: array(string()),
  allowed: optional(nullable(array(url()))),
});
export const GraffitiObjectSchema = extend(GraffitiPostObjectSchema, {
  url: url(),
  actor: url(),
});

export const GraffitiObjectUrlSchema = union([
  looseObject({
    url: url(),
  }),
  url(),
]);

export const GraffitiSessionSchema = looseObject({
  actor: url(),
});
export const GraffitiOptionalSessionSchema = optional(
  nullable(GraffitiSessionSchema),
);

export const GraffitiReadOptionsSchema = looseObject({
  session: GraffitiOptionalSessionSchema,
  refresh: optional(boolean()),
  maxSize: optional(union([int().check(nonnegative()), literal(Infinity)])),
});

export const GraffitiJSONSchemaSchema = union([boolean(), looseObject({})]);

export const GraffitiPostMediaSchema = looseObject({
  data: instanceof_(Blob),
  allowed: optional(nullable(array(url()))),
});
export const GraffitiMediaSchema = extend(GraffitiPostMediaSchema, {
  actor: url(),
});
export const GraffitiMediaAcceptSchema = looseObject({
  types: optional(array(string())),
  maxBytes: optional(int().check(nonnegative())),
});

const requestOptionsSchema = looseObject({ state: optional(string()) });

export class GraffitiRuntimeTypes implements Graffiti {
  sessionEvents: Graffiti["sessionEvents"];

  constructor(protected readonly graffiti: Graffiti) {
    this.sessionEvents = this.graffiti.sessionEvents;
  }

  login: Graffiti["login"] = (...args) => {
    const typedArgs = tuple([
      optional(extend(requestOptionsSchema, { actor: optional(url()) })),
    ]).parse(args);
    return this.graffiti.login(...typedArgs);
  };

  logout: Graffiti["logout"] = (...args) => {
    const typedArgs = tuple([GraffitiSessionSchema, optional(requestOptionsSchema)]).parse(args);
    return this.graffiti.logout(...typedArgs);
  };

  handleToActor: Graffiti["handleToActor"] = (...args) => {
    const typedArgs = tuple([string()]).parse(args);
    return this.graffiti.handleToActor(...typedArgs);
  };

  actorToHandle: Graffiti["actorToHandle"] = (...args) => {
    const typedArgs = tuple([url()]).parse(args);
    return this.graffiti.actorToHandle(...typedArgs);
  };

  // @ts-ignore - inferred types on post do not affect output
  post: Graffiti["post"] = (...args) => {
    const typedArgs = tuple([
      GraffitiPostObjectSchema,
      GraffitiSessionSchema,
    ]).parse(args);

    return this.graffiti.post<{}>(...typedArgs);
  };

  get: Graffiti["get"] = (...args) => {
    args[2] = normalizeGraffitiReadOptions(args[2]);
    const typedArgs = tuple([
      GraffitiObjectUrlSchema,
      GraffitiJSONSchemaSchema,
      GraffitiReadOptionsSchema,
    ]).parse(args);

    return this.graffiti.get<(typeof args)[1]>(
      typedArgs[0],
      typedArgs[1] as (typeof args)[1],
      typedArgs[2],
    );
  };

  delete: Graffiti["delete"] = (...args) => {
    const typedArgs = tuple([
      GraffitiObjectUrlSchema,
      GraffitiSessionSchema,
    ]).parse(args);
    return this.graffiti.delete(...typedArgs);
  };

  flush: Graffiti["flush"] = (...args) => {
    const typedArgs = tuple([
      GraffitiObjectUrlSchema,
      GraffitiSessionSchema,
    ]).parse(args);
    return this.graffiti.flush(...typedArgs);
  };

  sizeOf: Graffiti["sizeOf"] = (...args) => {
    const typedArgs = tuple([
      GraffitiPostObjectSchema,
      GraffitiOptionalSessionSchema,
    ]).parse(args);
    return this.graffiti.sizeOf(...typedArgs);
  };

  postMedia: Graffiti["postMedia"] = (...args) => {
    const typedArgs = tuple([
      GraffitiPostMediaSchema,
      GraffitiSessionSchema,
    ]).parse(args);
    return this.graffiti.postMedia(...typedArgs);
  };

  getMedia: Graffiti["getMedia"] = (...args) => {
    args[2] = normalizeGraffitiReadOptions(args[2]);
    const typedArgs = tuple([
      url(),
      GraffitiMediaAcceptSchema,
      GraffitiReadOptionsSchema,
    ]).parse(args);

    return this.graffiti.getMedia(...typedArgs);
  };

  deleteMedia: Graffiti["deleteMedia"] = (...args) => {
    const typedArgs = tuple([url(), GraffitiSessionSchema]).parse(args);

    return this.graffiti.deleteMedia(...typedArgs);
  };

  discover: Graffiti["discover"] = (...args) => {
    args[2] = normalizeGraffitiReadOptions(args[2]);
    const typedArgs = tuple([
      array(string()),
      GraffitiJSONSchemaSchema,
      GraffitiReadOptionsSchema,
    ]).parse(args);
    return this.graffiti.discover<(typeof args)[1]>(
      typedArgs[0],
      typedArgs[1] as (typeof args)[1],
      typedArgs[2],
    );
  };

  // @ts-ignore - inferred types on continueDiscover do not affect output
  continueDiscover: Graffiti["continueDiscover"] = (...args) => {
    args[1] = normalizeGraffitiReadOptions(args[1]);
    const typedArgs = tuple([string(), GraffitiReadOptionsSchema]).parse(
      args,
    );

    return this.graffiti.continueDiscover<{}>(...typedArgs);
  };
}
