import { createGraffiti, useProtocolTestEnvironment } from "./environment.js";
import { describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
} from "@graffiti-garden/api";
import { StorageBuckets } from "../../1-services/src/buckets/custom-cloudflare/index.js";
import { Inboxes } from "../../1-services/src/inboxes/custom-cloudflare/index.js";

describe("Prepared posts", () => {
  const { sessions } = useProtocolTestEnvironment();

  test.each([false, true])(
    "preparation assigns the final identity without publishing (private: %s)",
    async (privateObject) => {
      const [author, other] = sessions;
      const graffiti = createGraffiti();
      const prepared = await graffiti.preparePost(
        {
          value: { text: "prepared publication" },
          channels: [crypto.randomUUID()],
          ...(privateObject ? { allowed: [other.actor] } : {}),
        },
        author,
      );
      await expect(
        graffiti.get(prepared.object, {}, author),
      ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      await expect(
        graffiti.postPrepared(prepared, other),
      ).rejects.toBeInstanceOf(GraffitiErrorForbidden);
      await graffiti.postPrepared(prepared, author);
      expect(await graffiti.get(prepared.object, {}, author)).toEqual(
        prepared.object,
      );
      expect(
        await createGraffiti().get(prepared.object, {}, other),
      ).toMatchObject({ value: prepared.object.value });
      await graffiti.delete(prepared.object, author);
    },
  );

  test("retrying prepared bytes uses a new key after cleaning up the failed attempt", async () => {
    const author = sessions[0];
    const client = createGraffiti();
    const prepared = await client.preparePost(
      { value: { text: "same object, clean retry" }, channels: [] },
      author,
    );
    const put = vi.spyOn(StorageBuckets.prototype, "put");
    const pin = vi.spyOn(Inboxes.prototype, "pin");
    try {
      pin.mockImplementationOnce(async () => {
        // A reader can observe an announcement before publication finishes.
        await client.get(prepared.object, {}, author);
        throw new Error("pin failed");
      });
      await expect(client.postPrepared(prepared, author)).rejects.toThrow("pin failed");
      const [endpoint, failedKey] = put.mock.calls[0];
      await expect(new StorageBuckets().get(endpoint, failedKey)).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );

      await createGraffiti().postPrepared(prepared, author);
      expect(put).toHaveBeenCalledTimes(2);
      expect(put.mock.calls[1][1]).not.toBe(failedKey);
      expect(put.mock.calls[1][2]).toEqual(prepared.objectBytes);
      expect(await createGraffiti().get(prepared.object, {}, author)).toEqual(prepared.object);
      await client.delete(prepared.object, author);
    } finally {
      pin.mockRestore();
      put.mockRestore();
    }
  });
});
