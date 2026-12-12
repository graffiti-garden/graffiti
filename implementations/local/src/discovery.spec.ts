import { expect, test } from "vitest";
import { GraffitiLocalObjects } from "./objects";

test("a publication arriving during discovery is returned only by its continuation", async () => {
  class Objects extends GraffitiLocalObjects {
    afterClock?: () => Promise<void>;
    protected override async getOperationClock() {
      const clock = await super.getOperationClock();
      const publish = this.afterClock;
      this.afterClock = undefined;
      await publish?.();
      return clock;
    }
  }
  const objects = new Objects({
    pouchDBOptions: { name: `graffitiDb-${crypto.randomUUID()}` },
    continueBuffer: 0,
  });
  const session = { actor: "did:local:writer" };
  objects.afterClock = async () => {
    await objects.post({ value: { x: 1 }, channels: ["during-query"] }, session);
  };
  try {
    const initial = await objects.discover(["during-query"], {}, session).next();
    if (!initial.done)
      throw new Error("The concurrent post belongs to the next page");
    const next = objects.continueDiscover(initial.value.cursor, session);
    expect(await next.next()).toMatchObject({
      done: false,
      value: { object: { actor: session.actor, value: { x: 1 } } },
    });
    const end = await next.next();
    if (!end.done) throw new Error("Duplicate post");
    expect(
      (await objects.continueDiscover(end.value.cursor, session).next()).done,
    ).toBe(true);
  } finally {
    await (await objects.db).destroy();
  }
});

test("discovery defaults to 32 KiB per visible object and get defaults to unlimited", async () => {
  const objects = new GraffitiLocalObjects({ pouchDBOptions: { name: `size-${crypto.randomUUID()}` } });
  const session = { actor: "did:local:writer" };
  const draft = (bytes: number) => ({ value: { bytes: new Blob([new Uint8Array(bytes)]) }, channels: ["size"] });
  const limit = 32 * 1024;
  // These payloads all use the same three-byte CBOR byte-string header.
  const payload = limit - await objects.sizeOf(draft(4096), session) + 4096;
  try {
    const exact = await objects.post(draft(payload), session);
    const over = await objects.post(draft(payload + 1), session);
    expect(await objects.sizeOf(exact)).toBe(limit);
    expect(await objects.sizeOf(await objects.get(over, {}, session))).toBe(limit + 1);
    const results = [];
    for await (const entry of objects.discover(["size"], {}, session)) results.push(entry);
    expect(results).toEqual([{ object: exact }]);
    const unlimited = [];
    for await (const entry of objects.discover(["size"], {}, { session, maxSize: Infinity })) unlimited.push(entry);
    expect(unlimited).toEqual(expect.arrayContaining([{ object: exact }, { object: over }]));
  } finally {
    await (await objects.db).destroy();
  }
});
