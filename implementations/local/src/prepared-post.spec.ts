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

  test("preparation does not publish, and publication preserves the object's identity", async () => {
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
    await expect(
      local.postPrepared(prepared, { actor: "did:local:someone-else" }),
    ).rejects.toBeInstanceOf(GraffitiErrorForbidden);
    await local.postPrepared(prepared, session);
    // PouchDB's existing revision makes repeating this write harmless.
    await local.postPrepared(prepared, session);
    expect(await local.get(prepared.object, {}, session)).toEqual(
      prepared.object,
    );
    await local.delete(prepared.object, session);
  });
});
