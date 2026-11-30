import { describe, expect, test } from "vitest";
import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
} from "@graffiti-garden/api";
import { GraffitiLocal } from "./index";

describe("Prepared posts", () => {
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
