import { compileGraffitiObjectSchema, GraffitiErrorCursorExpired, type JSONSchema } from "@graffiti-garden/api";
import { array, boolean, int, literal, looseObject, nonnegative, strictObject, string, union } from "zod/mini";
import type { InboxRoute } from "../inbox-routes";
import { readSharedProjection } from "./transport";

const prefix = "graffiti.shared.query.v1:";
export const isSharedCursor = (value: string) => value.startsWith(prefix);
const retention = 30 * 24 * 60 * 60 * 1000;
const position = int().check(nonnegative());
const checkpoint = strictObject({
  version: literal(1), endpoint: string(), started: position,
  schema: union([boolean(), looseObject({})]),
  routes: array(union([strictObject({ url: string() }), strictObject({ channel: string() })])),
  after: array(position),
});

export async function sharedQuery(
  endpoint: string,
  input: { routes: InboxRoute[]; schema: JSONSchema } | { cursor: string },
  signal?: AbortSignal,
) {
  const now = Date.now();
  let state;
  if ("cursor" in input) {
    try { state = checkpoint.parse(JSON.parse(input.cursor.slice(prefix.length))); }
    catch { throw new GraffitiErrorCursorExpired("Invalid shared inbox cursor"); }
    if (state.endpoint !== endpoint || state.after.length !== state.routes.length || state.started + retention <= now) {
      throw new GraffitiErrorCursorExpired("Expired shared inbox cursor");
    }
  } else {
    state = { ...input, version: 1, endpoint, started: now, after: input.routes.map(() => 0) };
  }
  const matches = await compileGraffitiObjectSchema(state.schema);
  const results = [];
  let hasMore = false;
  // Bound simultaneous Wasm contexts and HTTP responses for broad discoveries.
  for (let start = 0; start < state.routes.length; start += 4) {
    const pages = await Promise.all(state.routes.slice(start, start + 4).map((route, index) =>
      readSharedProjection(endpoint, route, state.schema, state.after[start + index], signal)));
    for (const [index, page] of pages.entries()) {
      for (const entry of page.messages) {
        if (matches(entry.m.o)) {
          results.push(entry);
        }
      }
      state.after[start + index] = page.after;
      hasMore ||= page.hasMore;
    }
  }
  if (state.started + retention <= Date.now()) throw new GraffitiErrorCursorExpired("Expired shared inbox cursor");
  if (!hasMore) state.started = now;
  return { results, hasMore, cursor: prefix + JSON.stringify(state), waitTil: undefined };
}
