import { mockCacheStorage } from "../../../0-shared/tests/mock-cache-storage.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import { GraffitiDecentralized, Protocol } from "../../index.js";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { GraffitiErrorForbidden, GraffitiErrorNotFound } from "@graffiti-garden/api";
import { Inboxes, StorageBuckets } from "../../../1-services/src/index.js";
import { decentralizedSharedInbox } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { encodingMethods } from "../../src/methods.js";
import { InboxPayloadEncoder } from "../../../3-encodings/src/index.js";

describe("Object publication", () => {
  const fixture = useProtocolTestEnvironment();
  const { sessions } = fixture;

  test.each([false, true])(
    "a local post keeps its URL through publication (private: %s)",
    async (privateObject) => {
      const [author, other] = sessions;
      mockCacheStorage();
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const graffiti = new GraffitiDecentralized({
        defaultInboxEndpoints: [decentralizedSharedInbox],
        gracePeriod: 60_000,
      });
      const object = await graffiti.post(
        {
          value: { text: "local publication" },
          channels: [crypto.randomUUID()],
          ...(privateObject ? { allowed: [other.actor] } : {}),
        },
        author,
      );
      expect(await graffiti.get(object, {}, author)).toEqual(object);
      await expect(graffiti.flush(object.url, other)).rejects.toBeInstanceOf(
        GraffitiErrorForbidden,
      );
      expect(await fixture.environment.inboxMessagesFor(object.url)).toHaveLength(0);
      await graffiti.flush(object.url, author);
      expect(await graffiti.get(object, {}, author)).toEqual(object);
      expect(await createGraffiti().get(object, {}, other)).toMatchObject({
        url: object.url,
        value: object.value,
      });
      await graffiti.delete(object, author);
      await graffiti.flush(object.url, author);
    },
  );

  test("reads a large bucket record from its storage reference", async () => {
    const author = sessions[0];
    const value = { text: "x".repeat(64 * 1024) };
    const { object, recordBytes } = await new Protocol().prepareForStorage<{}>(
      { value, channels: [crypto.randomUUID()] },
      author.actor,
      "object",
    );
    const buckets = new StorageBuckets();
    const { serviceEndpoint, token } =
      fixture.sessionMethods.resolveSession(author).storageBucket;
    const key = crypto.randomUUID();
    await buckets.put(serviceEndpoint, key, recordBytes, token);
    try {
      // A URL lookup needs only a small index in the inbox.
      const inboxPayloads = new InboxPayloadEncoder();
      const payload = inboxPayloads.encode(encodingMethods.inboxPayload, {
        objectUrl: object.url,
        storageReference: { key, size: recordBytes.byteLength },
        kind: "object",
      });
      await new Inboxes().send(
        decentralizedSharedInbox,
        { ...object, value: {} },
        payload,
      );
      const result = await createGraffiti().get(object.url, {});
      expect(result.value).toEqual(value);
    } finally {
      await buckets.delete(serviceEndpoint, key, token);
    }
  });

  test.each([false, true])(
    "deletes both keys during a rotation (interrupted delete: %s)",
    async (interrupt) => {
      const author = sessions[0];
      const client = new Protocol({
        defaultInboxEndpoints: [decentralizedSharedInbox],
      });
      const { storageBucket, personalInbox } = client.sessions.resolveSession(author);
      const { object, recordBytes } = await client.prepareForStorage<{}>(
        { value: {}, channels: [] },
        author.actor,
        "object",
      );

      // During rotation the same bytes may be available under both keys.
      const keys = [crypto.randomUUID(), crypto.randomUUID()];
      for (const key of keys) {
        await client.buckets.put(
          storageBucket.serviceEndpoint,
          key,
          recordBytes,
          storageBucket.token,
        );
        const payload = client.inboxPayloadEncoder.encode(
          encodingMethods.inboxPayload,
          {
            objectUrl: object.url,
            storageReference: { key, size: recordBytes.byteLength },
            kind: "object",
          },
        );
        await client.inboxes.send(personalInbox.serviceEndpoint, object, payload);
        await client.inboxes.send(decentralizedSharedInbox, object, payload);

        // Cache the first announcement before the second key is added.
        // Deleting from this device still needs to remove both keys.
        if (key === keys[0]) await client.get(object, {}, author);
      }

      const deleteKey = StorageBuckets.prototype.delete;
      const remove = vi.spyOn(StorageBuckets.prototype, "delete");
      try {
        if (interrupt) {
          remove.mockImplementationOnce(deleteKey);
          remove.mockRejectedValueOnce(new Error("Bucket offline"));
          await expect(client.delete(object, author)).rejects.toThrow("Bucket offline");
          expect((await createGraffiti().get(object, {}, { refresh: true })).url).toBe(
            object.url,
          );
        }
        expect(await client.delete(object, author)).toEqual(object);
        for (const key of keys)
          expect(await client.buckets.has(storageBucket.serviceEndpoint, key)).toBe(
            false,
          );
        await expect(
          createGraffiti().get(object, {}, { refresh: true }),
        ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      } finally {
        remove.mockRestore();
      }
    },
  );
});
