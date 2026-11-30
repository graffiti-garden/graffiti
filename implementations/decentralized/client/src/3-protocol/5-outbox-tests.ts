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
import { StorageBuckets } from "../1-services/3-storage-buckets";
import { Inboxes } from "../1-services/4-inboxes";
import { mockCacheStorage } from "./4-discovery/cache-tests";
import type { GraffitiDecentralized } from "./5-graffiti";

/** Exercise the wrapper against real encoding, storage, inboxes, and pins. */
export function outboxTests(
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

    test("an optimistic reader sees deletion even when it missed publication", async () => {
      const session = useSessions()[0];
      const graffiti = wrap();
      const channels = [crypto.randomUUID()];
      const object = await graffiti.post({ value: {}, channels }, session);
      const discovery = graffiti.discover(channels, {}, session);
      expect(await discovery.next()).toMatchObject({ value: { object } });
      const end = await discovery.next();
      expect(end.done).toBe(true);
      if (!end.done) throw new Error("Expected the discovery cursor");

      // No backend query observes the object between publication and deletion.
      await graffiti.flush(object.url, session);
      await graffiti.delete(object, session);
      const updates = graffiti.continueDiscover(end.value.cursor, session);
      expect(await updates.next()).toMatchObject({
        value: { object, tombstone: true },
      });
      expect((await updates.next()).done).toBe(true);
    });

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

    test.each(["upload", "pin"] as const)(
      "an explicit %s failure requires a new post after reopening",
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
          const [endpoint, key, , token] = put.mock.calls[0];
          expect(remove).toHaveBeenCalledWith(endpoint, key, token);
          await expect(new StorageBuckets().get(endpoint, key)).rejects.toBeInstanceOf(
            GraffitiErrorNotFound,
          );
          const restored = wrap(useGraffiti(), cacheName);
          await restored.flush(object.url, author);
          expect(put.mock.calls).toHaveLength(1);
          const retried = await restored.post(
            { value: object.value, channels: object.channels },
            author,
          );
          expect(retried.url).not.toBe(object.url);
          await restored.flush(retried.url, author);
          expect(put.mock.calls).toHaveLength(2);
          expect(await useGraffiti().get(retried, {}, author)).toEqual(retried);
          await restored.delete(retried, author);
        } finally {
          pin.mockRestore();
          remove.mockRestore();
          put.mockRestore();
        }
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
