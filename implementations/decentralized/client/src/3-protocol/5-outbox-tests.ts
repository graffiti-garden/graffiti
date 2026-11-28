import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorForbidden,
  GraffitiErrorNotFound,
  type GraffitiSession,
} from "@graffiti-garden/api";
import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
  graffitiMediaTests,
} from "@graffiti-garden/api/tests";
import { GraffitiOutbox } from "@graffiti-garden/wrapper-outbox";
import type { DecentralizedTestEnvironment } from "../../test/environment";
import { StorageBuckets } from "../1-services/3-storage-buckets";
import { Inboxes } from "../1-services/4-inboxes";
import { mockCacheStorage } from "./4-discovery/cache-tests";
import type { GraffitiDecentralized } from "./5-graffiti";

/** Exercise the wrapper against real encoding, storage, inboxes, and pins. */
export function outboxTests(
  environment: DecentralizedTestEnvironment,
  useGraffiti: () => GraffitiDecentralized,
  useSessions: () => GraffitiSession[],
) {
  describe("Outbox with decentralized storage", () => {
    // The conformance suites run concurrently and share an origin's storage.
    beforeAll(() => {
      mockCacheStorage();
    });
    afterAll(() => vi.unstubAllGlobals());

    function wrap(
      graffiti = useGraffiti(),
      cacheName = crypto.randomUUID(),
      gracePeriod = 60_000,
    ) {
      return new GraffitiOutbox({
        graffiti,
        cacheName,
        gracePeriod,
        preparePost: graffiti.preparePost,
        postPrepared: graffiti.postPrepared,
      });
    }

    describe.each([0, 60_000])(
      "conformance with %i ms grace",
      (gracePeriod) => {
        const cacheName = crypto.randomUUID();
        const useOutbox = () => wrap(useGraffiti(), cacheName, gracePeriod);
        const alice = () => useSessions()[0];
        const bob = () => useSessions()[1];
        graffitiCRUDTests(useOutbox, alice, bob);
        graffitiDiscoverTests(useOutbox, alice, bob);
        graffitiMediaTests(useOutbox, alice, bob);
      },
    );

    test.each([false, true])(
      "preparation and repeated publication preserve identity (private: %s)",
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
        await useGraffiti().postPrepared(prepared, author);
        expect(await graffiti.get(prepared.object, {}, author)).toEqual(
          prepared.object,
        );
        expect(
          await useGraffiti().get(prepared.object, {}, other),
        ).toMatchObject({ value: prepared.object.value });
        const rows = await (await environment.database())
          .prepare(
            "SELECT COUNT(*) AS count FROM inbox_messages WHERE json_extract(object, '$.url') = ?",
          )
          .bind(prepared.object.url)
          .first<{ count: number }>();
        expect(rows?.count).toBe(2); // Owner plus shared inbox or private recipient.

        await graffiti.delete(prepared.object, author);
        // The persisted verification cache also protects a restored client from
        // retrying a publication that this browser has already seen deleted.
        await useGraffiti().postPrepared(prepared, author);
        await expect(
          useGraffiti().get(prepared.object, {}, author),
        ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      },
    );

    test.each(["upload", "pin"] as const)(
      "a failed %s resumes after reopening with the same bytes and storage key",
      async (stage) => {
        const author = useSessions()[0];
        const client = useGraffiti();
        const cacheName = crypto.randomUUID();
        const graffiti = wrap(client, cacheName);
        const originalPut = StorageBuckets.prototype.put;
        const put = vi.spyOn(StorageBuckets.prototype, "put");
        const remove = vi.spyOn(StorageBuckets.prototype, "delete");
        const pin = vi.spyOn(Inboxes.prototype, "pin");
        try {
          const object = await graffiti.post(
            { value: { text: "retry me" }, channels: [] },
            author,
          );
          expect(put).not.toHaveBeenCalled();
          if (stage === "upload") {
            put.mockImplementationOnce(async function (
              this: StorageBuckets,
              ...args
            ) {
              await originalPut.apply(this, args);
              throw new Error("response lost");
            });
          } else {
            pin.mockRejectedValueOnce(new Error("response lost"));
          }
          await expect(graffiti.flush(object.url, author)).rejects.toThrow(
            "response lost",
          );
          expect(remove).not.toHaveBeenCalled();
          const restored = wrap(useGraffiti(), cacheName);
          expect(await restored.get(object, {}, author)).toEqual(object);
          await restored.flush(object.url, author);
          expect(put.mock.calls).toHaveLength(2);
          expect(put.mock.calls[1]).toEqual(put.mock.calls[0]);
          expect(await useGraffiti().get(object, {}, author)).toEqual(object);
          await restored.delete(object, author);
        } finally {
          pin.mockRestore();
          remove.mockRestore();
          put.mockRestore();
        }
      },
    );
  });
}
