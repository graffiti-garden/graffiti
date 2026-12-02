import { describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  type GraffitiSession,
} from "@graffiti-garden/api";
import { StorageBuckets } from "../1-services/3-storage-buckets";
import { Inboxes } from "../1-services/4-inboxes";
import type { GraffitiDecentralized } from "./5-graffiti";

export function preparedPostTests(
  useGraffiti: () => GraffitiDecentralized,
  useSessions: () => GraffitiSession[],
) {
  describe("Prepared posts", () => {
    test.each([false, true])(
      "preparation assigns the final identity without publishing (private: %s)",
      async (privateObject) => {
        const [author, other] = useSessions();
        const graffiti = useGraffiti();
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
          await useGraffiti().get(prepared.object, {}, other),
        ).toMatchObject({ value: prepared.object.value });
        await graffiti.delete(prepared.object, author);
      },
    );

    test("retrying prepared bytes uses a new key after cleaning up the failed attempt", async () => {
      const author = useSessions()[0];
      const client = useGraffiti();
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

        await useGraffiti().postPrepared(prepared, author);
        expect(put).toHaveBeenCalledTimes(2);
        expect(put.mock.calls[1][1]).not.toBe(failedKey);
        expect(put.mock.calls[1][2]).toEqual(prepared.objectBytes);
        expect(await useGraffiti().get(prepared.object, {}, author)).toEqual(prepared.object);
        await client.delete(prepared.object, author);
      } finally {
        pin.mockRestore();
        put.mockRestore();
      }
    });
  });
}
