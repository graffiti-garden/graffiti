import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
const { compileGraffitiObjectSchema } = createRequire(import.meta.url)("@graffiti-garden/api");
import { tsImport } from "tsx/esm/api";
const { factsFor, planFilter, unindexed } = await tsImport("../../client/src/1-services/shared-inbox/filters.ts", import.meta.url);

function candidate(node, facts) {
  if (typeof node === "boolean") return node;
  if ("eq" in node) return facts.some(f => f.term === node.eq);
  if ("range" in node) {
    const { term, op, value } = node.range;
    return facts.some(f => f.term === term && ({
      $gte: f.n >= value, $gt: f.n > value, $lte: f.n <= value, $lt: f.n < value,
    })[op]);
  }
  if ("not" in node) return !candidate(node.not, facts);
  if ("and" in node) return node.and.every(child => candidate(child, facts));
  return node.or.some(child => candidate(child, facts));
}

test("search pruning preserves every result accepted by Graffiti's JSON Schema validator", async () => {
  const wrap = x => ({ properties: { value: x } });
  const data = [{}, { p: 1 }, { p: -0.25 }, { p: null }, { p: "1" }, { p: false }, { p: {} },
    { p: { q: 2 } }, { p: [1, 2] }, { "a.b": 2 }, { a: { b: 2 } }, { p: { q: "text" } }];
  const criteria = [
    { type: ["string", "null"] }, { type: "integer" }, { minimum: 0.2 }, { const: false },
    { type: "number", nullable: true, exclusiveMinimum: -0.26 },
    { type: "object", nullable: true, required: ["q"] },
    { properties: { q: { enum: [2, "text"] } } }, { oneOf: [{ type: "array" }, { items: { type: "number" } }] },
    { allOf: [{ maximum: 1 }, { anyOf: [{ const: 1 }, { pattern: "^text" }] }] },
    { not: { type: "string" } }, { const: { q: 2 } }, { required: ["toString"] },
  ];
  const schemas = [{
    properties: { allowed: { type: "array" }, channels: { minItems: 1 } },
  }, wrap({ required: ["a.b"], properties: { "a.b": { const: 2 } } })];
  for (const criterion of criteria) for (const required of [[], ["p"]]) {
    schemas.push(wrap({ required, properties: { p: criterion } }));
  }
  for (const schema of schemas) {
    const validate = await compileGraffitiObjectSchema(schema);
    const plan = planFilter(schema);
    for (const value of data) {
      const object = { channels: ["known"], actor: "did:example:author", url: "https://object.test/1", value };
      if (validate(object)) assert.ok(candidate(plan, factsFor(object)), JSON.stringify({ schema, value }));
    }
  }
  const large = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [i, i]));
  const facts = factsFor({ channels: [], actor: "did:example:a", url: "https://test/1", value: large });
  assert.deepEqual(facts, [{ term: unindexed }]);
  assert.ok(candidate(planFilter(wrap({ required: ["1000"] })), facts));
});
