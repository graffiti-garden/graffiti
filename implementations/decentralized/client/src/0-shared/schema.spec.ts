import { expect, test } from "vitest";
import { compileGraffitiObjectSchema } from "@graffiti-garden/api/utilities";
import { transformSchema } from "./schema.js";

const note = {
  actor: "did:example:alice",
  url: "graffiti:note",
  value: { channels: "music" },
  channels: ["garden"],
};
const byActor = { properties: { actor: { const: note.actor } } };
const byValue = { properties: { value: { required: ["channels"] } } };
const byChannel = { properties: { channels: { contains: { const: "garden" } } } };

test("only top-level channels and recipients depend on the reader", () => {
  const schema = {
    properties: {
      ...byActor.properties,
      ...byValue.properties,
      ...byChannel.properties,
      allowed: { maxItems: 1 },
      url: { const: note.url },
    },
    required: ["value", "channels", "allowed"],
  };
  const original = structuredClone(schema);
  expect(transformSchema(schema)).toEqual({
    exact: false,
    schema: {
      properties: {
        ...byActor.properties,
        ...byValue.properties,
        url: { const: note.url },
      },
      required: ["value"],
    },
  });
  expect(schema).toEqual(original);
});

test("two exclusive branches can overlap after masking", async () => {
  const schema = {
    oneOf: [{ allOf: [byActor, byChannel] }, { allOf: [byValue, { not: byChannel }] }],
  };
  expect((await compileGraffitiObjectSchema(schema))(note)).toBe(true);
  const filter = await compileGraffitiObjectSchema(transformSchema(schema).schema);
  expect(filter({ ...note, channels: [] })).toBe(true);
  expect(filter({ ...note, actor: "did:example:bob", value: {} })).toBe(false);
});

test("an uncertain negation or alternative cannot exclude a candidate", () => {
  for (const schema of [
    { not: { allOf: [byActor, byChannel] } },
    { anyOf: [byActor, byChannel] },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional
    { if: byChannel, then: byValue, else: byActor },
    { additionalProperties: false },
  ]) {
    expect(transformSchema(schema)).toEqual({ schema: {}, exact: false });
  }
});

test("a local reference stays with the original schema", () => {
  const input = {
    definitions: { note: byValue.properties.value },
    properties: { ...byActor.properties, value: { $ref: "#/definitions/note" } },
  };
  expect(transformSchema(input)).toEqual({ schema: byActor, exact: false });
});

test("a complete filter can keep negation and exclusive alternatives", () => {
  const schema = { oneOf: [byActor, { not: byValue }] };
  expect(transformSchema(schema)).toEqual({ schema, exact: true });
});
