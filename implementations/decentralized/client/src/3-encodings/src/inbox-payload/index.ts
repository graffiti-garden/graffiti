import { encode as encodeCbor } from "@ipld/dag-cbor";
import {
  array,
  int,
  nonnegative,
  nullable,
  optional,
  strictObject,
  string,
  union,
  type infer as Infer,
} from "zod/mini";
import type { InboxPayload, InboxPayloadEncoder as API } from "../../index.js";
import {
  ByteStringSchema,
  RecordKindCodeSchema,
  encodeRecordKind,
  recordKinds,
  requireDagCborV1,
  prefixDagCborV1,
  decodeDagCborV1,
} from "../dag-cbor.js";

const unsignedInteger = int().check(nonnegative());
const liveAnnouncement = strictObject({
  u: string(),
  k: string(),
  s: unsignedInteger,
  c: optional(array(string())),
  a: optional(nullable(array(string()))),
  r: optional(RecordKindCodeSchema),
  p: optional(
    union([
      array(ByteStringSchema),
      strictObject({ t: ByteStringSchema, i: unsignedInteger }),
    ]),
  ),
});
const wirePayload = union([liveAnnouncement, strictObject({ u: string() })]);

function pack({ objectUrl, storageReference, ...fields }: InboxPayload) {
  if (storageReference === undefined) {
    if (Object.keys(fields).length)
      throw new Error("A deletion hint takes only an object URL");
    return { u: objectUrl };
  }

  const { kind, channels, allowed } = fields;
  const wire: Infer<typeof liveAnnouncement> = {
    u: objectUrl,
    k: storageReference.key,
    s: storageReference.size,
  };
  if (kind !== undefined) wire.r = encodeRecordKind(kind);
  if (channels !== undefined) wire.c = channels;

  // Parallel arrays avoid repeating field names for every recipient.
  if (Array.isArray(allowed)) {
    wire.a = allowed.map(({ actor }) => actor);
    wire.p = allowed.map(({ ticket }) => ticket);
  } else if (allowed === null) {
    wire.a = null;
  } else if (allowed !== undefined) {
    wire.a = [allowed.actor];
    wire.p = { t: allowed.ticket, i: allowed.index };
  }
  return wire;
}

export class InboxPayloadEncoder implements API {
  encode(method: string, payload: InboxPayload) {
    requireDagCborV1(method);
    const wire = wirePayload.parse(pack(payload));
    return prefixDagCborV1(encodeCbor(wire));
  }

  decode(bytes: Uint8Array): InboxPayload {
    const wire = wirePayload.parse(decodeDagCborV1(bytes));
    if (!("k" in wire)) return { objectUrl: wire.u };

    const payload: InboxPayload = {
      objectUrl: wire.u,
      storageReference: { key: wire.k, size: wire.s },
    };
    if (wire.r !== undefined) payload.kind = recordKinds[wire.r];
    if (wire.c !== undefined) payload.channels = wire.c;

    const { a: actors, p: proof } = wire;
    if (proof === undefined) {
      if (Array.isArray(actors)) throw new Error("Missing recipient tickets");
      if (actors === null) payload.allowed = null;
    } else if (Array.isArray(proof)) {
      if (actors?.length !== proof.length)
        throw new Error("Expected one ticket per recipient");
      payload.allowed = actors.map((actor, i) => ({ actor, ticket: proof[i] }));
    } else {
      if (actors?.length !== 1) throw new Error("Expected a single recipient");
      payload.allowed = { actor: actors[0], ticket: proof.t, index: proof.i };
    }
    return payload;
  }
}
