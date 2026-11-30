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
