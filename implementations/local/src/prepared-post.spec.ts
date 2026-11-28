import { describe, expect, test } from "vitest";
import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
} from "@graffiti-garden/api";
import { GraffitiLocal } from "./index";
import { GraffitiLocalObjects } from "./objects";

describe("Prepared posts", () => {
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
    const session = { actor: "did:local:prepared" };
    const prepared = await objects.preparePost(
      { value: {}, channels: ["during-query"] },
      session,
    );
    objects.afterClock = () => objects.postPrepared(prepared, session);
    const initial = await objects
      .discover(["during-query"], {}, session)
      .next();
    if (!initial.done)
      throw new Error("The concurrent post belongs to the next page");
    const next = objects.continueDiscover(initial.value.cursor, session);
    expect((await next.next()).value).toEqual({
      object: { ...prepared.object, allowed: undefined },
    });
    const end = await next.next();
    if (!end.done) throw new Error("Duplicate post");
    expect(
      (await objects.continueDiscover(end.value.cursor, session).next()).done,
    ).toBe(true);
    await (await objects.db).destroy();
  });

  test("preparation does not publish, and retries preserve an object's identity and deletion", async () => {
    const local = new GraffitiLocal({
      pouchDBOptions: { name: `graffitiDb-${crypto.randomUUID()}` },
    });
    const session = { actor: "did:local:prepared" };
    const prepared = await local.preparePost(
      { value: { z: 1, a: 2 }, channels: [] },
      session,
    );
    await expect(local.get(prepared.object, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
    await local.postPrepared(prepared, session);
    prepared.object.value = { a: 2, z: 1 }; // JSON property order doesn't change its content.
    await local.postPrepared(prepared, session);
    expect(await local.get(prepared.object, {}, session)).toEqual(
      prepared.object,
    );
    await local.delete(prepared.object, session);
    await local.postPrepared(prepared, session);
    await expect(local.get(prepared.object, {})).rejects.toBeInstanceOf(
      GraffitiErrorNotFound,
    );
  });

  test("a prepared URL cannot be reused for different content or another actor", async () => {
    const local = new GraffitiLocal({
      pouchDBOptions: { name: `graffitiDb-${crypto.randomUUID()}` },
    });
    const session = { actor: "did:local:prepared" };
    const prepared = await local.preparePost(
      { value: { x: 1 }, channels: [] },
      session,
    );
    await expect(
      local.postPrepared(prepared, { actor: "did:local:someone-else" }),
    ).rejects.toBeInstanceOf(GraffitiErrorForbidden);
    await local.postPrepared(prepared, session);
    const changed = { object: { ...prepared.object, value: { x: 2 } } };
    await expect(local.postPrepared(changed, session)).rejects.toThrow(
      "different object",
    );
    expect(await local.get(prepared.object, {}, session)).toEqual(
      prepared.object,
    );
  });
});
