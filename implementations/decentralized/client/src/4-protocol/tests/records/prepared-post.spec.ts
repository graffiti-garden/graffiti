import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import { describe, expect, test, vi } from "vitest";
import { GraffitiErrorForbidden, GraffitiErrorNotFound } from "@graffiti-garden/api";
import { Inboxes, StorageBuckets } from "../../../1-services/src/index.js";
import { decentralizedSharedInbox } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { encodingMethods } from "../../src/methods.js";
import { InboxPayloadEncoder } from "../../../3-encodings/src/index.js";

describe("Prepared posts", () => {
  const fixture = useProtocolTestEnvironment();
  const { sessions } = fixture;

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
      await expect(graffiti.get(prepared.object, {}, author)).rejects.toBeInstanceOf(
        GraffitiErrorNotFound,
      );
      await expect(graffiti.postPrepared(prepared, other)).rejects.toBeInstanceOf(
        GraffitiErrorForbidden,
      );
      await graffiti.postPrepared(prepared, author);
      expect(await graffiti.get(prepared.object, {}, author)).toEqual(prepared.object);
      expect(await createGraffiti().get(prepared.object, {}, other)).toMatchObject({
        value: prepared.object.value,
      });
      await graffiti.delete(prepared.object, author);
    },
  );

  test("reads a large bucket record from its inbox reference", async () => {
    const author = sessions[0];
    const value = { text: "x".repeat(64 * 1024) };
    const { object, objectBytes } = await createGraffiti().preparePost(
      { value, channels: [crypto.randomUUID()] },
      author,
    );
    const buckets = new StorageBuckets();
    const { serviceEndpoint, token } =
      fixture.sessionMethods.resolveSession(author).storageBucket;
    const storageBucketKey = crypto.randomUUID();
    await buckets.put(serviceEndpoint, storageBucketKey, objectBytes, token);
    try {
      // A URL lookup needs only a small index in the inbox.
      const inboxPayloads = new InboxPayloadEncoder();
      const payload = inboxPayloads.encode(encodingMethods.inboxPayload, {
        objectUrl: object.url,
        record: { storageBucketKey, kind: "object", size: objectBytes.byteLength },
      });
      await new Inboxes().send(
        decentralizedSharedInbox,
        { ...object, value: {} },
        payload,
      );
      const result = await createGraffiti().get(object.url, {});
      expect(result.value).toEqual(value);
    } finally {
      await buckets.delete(serviceEndpoint, storageBucketKey, token);
    }
  });

  test("a reader who saw a rollback can verify the successful retry", async () => {
    const author = sessions[0];
    const client = createGraffiti();
    const prepared = await client.preparePost(
      { value: { text: "same object, clean retry" }, channels: [] },
      author,
    );
    const reader = createGraffiti();
    const send = Inboxes.prototype.send;
    const announcement = vi.spyOn(Inboxes.prototype, "send");
    try {
      announcement.mockImplementation(async function (this: Inboxes, ...args) {
        const id = await send.apply(this, args);
        if (args[0] !== decentralizedSharedInbox) return id;
        // The shared inbox accepted the message, but its response was lost.
        await reader.get(prepared.object, {});
        throw new Error("send failed");
      });
      await expect(client.postPrepared(prepared, author)).rejects.toThrow(
        "send failed",
      );
    } finally {
      announcement.mockRestore();
    }
    const refresh = () => reader.get(prepared.object, {}, { refresh: true });
    await expect(refresh()).rejects.toBeInstanceOf(GraffitiErrorNotFound);

    await createGraffiti().postPrepared(prepared, author);
    await expect(refresh()).resolves.toEqual(prepared.object);
    await client.delete(prepared.object, author);
  });

  test("a failed retry leaves a previous successful publication readable", async () => {
    const author = sessions[0];
    const client = createGraffiti();
    const prepared = await client.preparePost(
      { value: {}, channels: ["garden"] },
      author,
    );
    await client.postPrepared(prepared, author);

    // The outbox did not record the first success and publishes the same data again.
    const announcement = vi
      .spyOn(Inboxes.prototype, "send")
      .mockRejectedValueOnce(new Error("Offline"));
    try {
      await expect(client.postPrepared(prepared, author)).rejects.toThrow("Offline");
      await expect(
        createGraffiti().get(prepared.object, {}, { refresh: true }),
      ).resolves.toEqual({
        ...prepared.object,
        channels: [],
      });
    } finally {
      announcement.mockRestore();
      await client.delete(prepared.object, author);
    }
  });

  test.each([false, true])(
    "deletes every stored copy of a retried post (interrupted delete: %s)",
    async (interrupt) => {
      const author = sessions[0];
      const client = createGraffiti();
      const prepared = await client.preparePost(
        { value: {}, channels: ["garden"] },
        author,
      );
      await client.postPrepared(prepared, author);
      // The outbox can replay a post whose success was lost on restart.
      await createGraffiti().postPrepared(prepared, author);

      const deleteKey = StorageBuckets.prototype.delete;
      const remove = vi.spyOn(StorageBuckets.prototype, "delete");
      try {
        if (interrupt) {
          remove.mockImplementationOnce(deleteKey);
          remove.mockRejectedValueOnce(new Error("Bucket offline"));
          await expect(client.delete(prepared.object, author)).rejects.toThrow(
            "Bucket offline",
          );
          expect(
            (await createGraffiti().get(prepared.object, {}, { refresh: true })).url,
          ).toBe(prepared.object.url);
        }
        expect(await client.delete(prepared.object, author)).toEqual(prepared.object);
        await expect(
          createGraffiti().get(prepared.object, {}, { refresh: true }),
        ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      } finally {
        remove.mockRestore();
      }
    },
  );
});
