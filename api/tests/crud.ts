import { it, expect, expectTypeOf, describe, beforeAll } from "vitest";
import type {
  Graffiti,
  GraffitiSession,
  JSONSchema,
} from "@graffiti-garden/api";
import {
  GraffitiBytesJSONSchema,
  GraffitiErrorNotFound,
  GraffitiErrorSchemaMismatch,
  GraffitiErrorInvalidSchema,
  GraffitiErrorForbidden,
} from "@graffiti-garden/api";
import { graffitiToCBOR } from "@graffiti-garden/api/utilities";
import { randomString, randomUrl } from "./utils.js";
import { randomPostObject } from "@graffiti-garden/api/tests";

export const graffitiCRUDTests = (
  useGraffiti: () => Pick<Graffiti, "post" | "get" | "delete" | "flush" | "sizeOf">,
  useSession1: () => GraffitiSession | Promise<GraffitiSession>,
  useSession2: () => GraffitiSession | Promise<GraffitiSession>,
) => {
  describe.concurrent(
    "CRUD",
    {
      timeout: 20000,
    },
    () => {
      let graffiti: ReturnType<typeof useGraffiti>;
      let session: GraffitiSession;
      let session1: GraffitiSession;
      let session2: GraffitiSession;
      beforeAll(async () => {
        graffiti = useGraffiti();
        session1 = await useSession1();
        session = session1;
        session2 = await useSession2();
      });

      it("get nonexistant object", async () => {
        await expect(graffiti.get(randomUrl(), {})).rejects.toThrow(
          GraffitiErrorNotFound,
        );
      });

      it("post, get, delete", async () => {
        const value = {
          something: "hello, world~ c:",
          nested: { tags: ["hello", "world"] },
        };
        const channels = [randomString(), randomString()];

        // Post the object
        const previous = await graffiti.post<{}>({ value: structuredClone(value), channels }, session);
        expect(URL.canParse(previous.url)).toBe(true);
        expect(previous.value).toEqual(expect.objectContaining(value));
        expect(previous.channels).toEqual(channels);
        expect(previous.allowed).toEqual(undefined);
        expect(previous.actor).toEqual(session.actor);

        // Get it back
        const gotten = await graffiti.get(previous, {});
        expect(gotten.value).toEqual(previous.value);
        expect(gotten.channels).toEqual([]);
        expect(gotten.allowed).toBeUndefined();
        expect(gotten.url).toEqual(previous.url);
        expect(gotten.actor).toEqual(previous.actor);

        // Delete it
        const deleted = await graffiti.delete(gotten, session);
        expect(deleted.value).toEqual(previous.value);
        expect(deleted.channels).toEqual(channels);
        expect(deleted.allowed).toBeUndefined();
        expect(deleted.actor).toEqual(session.actor);
        expect(deleted.url).toEqual(previous.url);

        // Get is not found
        await expect(graffiti.get(gotten, {})).rejects.toBeInstanceOf(
          GraffitiErrorNotFound,
        );

        // Delete it again
        await expect(graffiti.delete(gotten, session)).rejects.toThrow(
          GraffitiErrorNotFound,
        );
      });

      it("post then delete with wrong actor", async () => {
        const posted = await graffiti.post<{}>(
          { value: {}, channels: [] },
          session2,
        );

        await expect(graffiti.delete(posted, session1)).rejects.toThrow(
          GraffitiErrorForbidden,
        );
      });

      it("post and get with schema", async () => {
        const schema = {
          properties: {
            value: {
              properties: {
                something: {
                  type: "string",
                },
                another: {
                  type: "array",
                  items: {
                    type: "number",
                  },
                },
                deeper: {
                  type: "object",
                  properties: {
                    deepProp: {
                      type: "string",
                    },
                  },
                  required: ["deepProp"],
                },
              },
              required: ["another", "deeper"],
            },
          },
        } as const satisfies JSONSchema;

        const goodValue = {
          something: "hello",
          another: [1, 2, 3],
          deeper: {
            deepProp: "hello",
          },
        };

        const posted = await graffiti.post<typeof schema>(
          {
            value: goodValue,
            channels: [],
          },
          session,
        );
        const gotten = await graffiti.get(posted, schema);

        expect(gotten.value.something).toEqual(goodValue.something);
        expect(gotten.value.another).toEqual(goodValue.another);
        expect(gotten.value.another[0]).toEqual(1);
        expect(gotten.value.deeper.deepProp).toEqual(goodValue.deeper.deepProp);
      });

      it("posts, gets, and deletes nested byte strings", async () => {
        const parts = [
          new Blob(),
          new Blob([Uint8Array.of(1, 0, 255, 2)]).slice(1, 3, "application/octet-stream"),
        ];
        const schema = {
          properties: {
            value: {
              properties: { parts: { type: "array", items: GraffitiBytesJSONSchema } },
              required: ["parts"],
            },
          },
        } as const satisfies JSONSchema;
        const posted = await graffiti.post<typeof schema>({ value: { parts }, channels: [] }, session);
        const gotten = await graffiti.get(posted, schema);
        expectTypeOf(posted.value.parts[0]).toEqualTypeOf<Blob>();
        expectTypeOf(gotten.value.parts[0]).toEqualTypeOf<Blob>();
        const deleted = await graffiti.delete(gotten, session);
        for (const value of [posted.value, gotten.value, deleted.value as typeof gotten.value]) {
          expect(value.parts.map(part => part.type)).toEqual(["", ""]);
          const bytes = await Promise.all(value.parts.map(part => part.arrayBuffer()));
          expect(bytes.map(buffer => new Uint8Array(buffer))).toEqual([new Uint8Array(), Uint8Array.of(0, 255)]);
        }
        await expect(graffiti.get(gotten, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      });

      it("post and get with invalid schema", async () => {
        const posted = await graffiti.post<{}>(
          { value: {}, channels: [] },
          session,
        );
        await expect(
          graffiti.get(posted, {
            properties: {
              value: {
                //@ts-ignore
                type: "asdf",
              },
            },
          }),
        ).rejects.toThrow(GraffitiErrorInvalidSchema);
      });

      it("post and get with wrong schema", async () => {
        const posted = await graffiti.post<{}>(
          {
            value: {
              hello: "world",
            },
            channels: [],
          },
          session,
        );

        await expect(
          graffiti.get(posted, {
            properties: {
              value: {
                properties: {
                  hello: {
                    type: "number",
                  },
                },
              },
            },
          }),
        ).rejects.toThrow(GraffitiErrorSchemaMismatch);
      });

      it("post and get with boolean schemas", async () => {
        const posted = await graffiti.post<{}>(
          { value: {}, channels: [] },
          session,
        );

        await expect(graffiti.get(posted, true)).resolves.toEqual(posted);
        await expect(graffiti.get(posted, false)).rejects.toThrow(
          GraffitiErrorSchemaMismatch,
        );
      });

      it("rejects malformed URLs", async () => {
        const invalidUrl = "not a URL";

        await expect(
          Promise.resolve().then<void>(
            async () => void (await graffiti.get(invalidUrl, {})),
          ),
        ).rejects.toThrow();
        await expect(
          Promise.resolve().then<void>(
            async () =>
              void (await graffiti.post<{}>(
                { value: {}, channels: [], allowed: [invalidUrl] },
                session,
              )),
          ),
        ).rejects.toThrow();
        await expect(
          Promise.resolve().then<void>(
            async () =>
              void (await graffiti.post<{}>(
                { value: {}, channels: [] },
                { ...session, actor: invalidUrl },
              )),
          ),
        ).rejects.toThrow();
      });

      it("post and get with empty access control", async () => {
        const value = {
          um: "hi",
        };
        const allowed = [randomUrl()];
        const channels = [randomString()];
        const posted = await graffiti.post<{}>(
          { value, allowed, channels },
          session1,
        );

        // Get it with authenticated session
        const gotten = await graffiti.get(posted, {}, { session: session1 });
        expect(gotten.url).toEqual(posted.url);
        expect(gotten.actor).toEqual(session1.actor);
        expect(posted.value).toEqual(expect.objectContaining(value));
        expect(gotten.value).toEqual(posted.value);
        expect(gotten.allowed).toEqual(allowed);
        expect(gotten.channels).toEqual(channels);

        // But not without session
        await expect(graffiti.get(posted, {})).rejects.toBeInstanceOf(
          GraffitiErrorNotFound,
        );

        // Or the wrong session
        await expect(graffiti.get(posted, {}, { session: session2 })).rejects.toBeInstanceOf(
          GraffitiErrorNotFound,
        );
      });

      it("post and get with specific access control", async () => {
        const value = {
          um: "hi",
        };
        const allowed = [randomUrl(), session2.actor, randomUrl()];
        const channels = [randomString()];
        const posted = await graffiti.post<{}>(
          {
            value,
            allowed,
            channels,
          },
          session1,
        );

        // Get it with authenticated session
        const gotten = await graffiti.get(posted, {}, { session: session1 });
        expect(gotten.url).toEqual(posted.url);
        expect(gotten.actor).toEqual(session1.actor);
        expect(posted.value).toEqual(expect.objectContaining(value));
        expect(gotten.value).toEqual(posted.value);
        expect(gotten.allowed).toEqual(allowed);
        expect(gotten.channels).toEqual(channels);

        // But not without session
        await expect(graffiti.get(posted, {})).rejects.toBeInstanceOf(
          GraffitiErrorNotFound,
        );

        const gotten2 = await graffiti.get(posted, {}, { session: session2 });
        expect(gotten.url).toEqual(posted.url);
        expect(gotten.actor).toEqual(session1.actor);
        expect(gotten2.value).toEqual(posted.value);
        // They should only see that is is private to them
        expect(gotten2.allowed).toEqual([session2.actor]);
        // And not see any channels
        expect(gotten2.channels).toEqual([]);
      });

      it("post and get with extra values", async () => {
        const value = {
          something: "hello, world~ c:",
        };
        const channels = [randomString(), randomString()];

        const post = {
          value,
          channels,
          extra: "extra value",
        };

        // Post the object
        const output = await graffiti.post<{}>(post, session);
        expect(output.actor).toEqual(session1.actor);
        expect(output.value).toEqual(expect.objectContaining(value));
        expect(output.allowed).toBeUndefined();
        expect(output.channels).toEqual(channels);
        expect(output).not.toHaveProperty("extra");

        const gotten = await graffiti.get<{}>(output, {}, { session: session1 });
        expect(gotten).toEqual(output);
      });

      it("flush resolves when there is nothing pending", async () => {
        await graffiti.flush(randomUrl(), session);
      });

      it("can confirm the same post or deletion again", async () => {
        const post = await graffiti.post<{}>(randomPostObject(), session);
        await graffiti.flush(post.url, session);
        await graffiti.flush(post.url, session);

        await graffiti.delete(post, session);
        await graffiti.flush(post.url, session);
        await graffiti.flush(post.url, session);
        await expect(graffiti.get(post, {})).rejects.toBeInstanceOf(GraffitiErrorNotFound);
      });

      it("multi 'device' get", async () => {
        const graffiti1 = useGraffiti();
        const graffiti2 = useGraffiti();

        const prepost = randomPostObject();
        const posted = await graffiti1.post<{}>(prepost, session1);

        const gotten1 = await graffiti1.get(posted, {}, { session: session1 });

        // Flush before getting from graffiti2 to ensure that
        // the post has propagated to the other instance.
        await graffiti1.flush(posted, session1);
        const gotten2 = await graffiti2.get(posted, {}, { session: session1 });
        expect(gotten1).toEqual(posted);
        expect(gotten2).toEqual(posted);

        await graffiti1.delete(posted, session1);

        await expect(graffiti1.get(posted, {}, { session: session1 })).rejects.toThrow(
          GraffitiErrorNotFound,
        );

        // Flush to ensure that the delete has propagated to the other instance.
        await graffiti1.flush({ url: posted.url }, session1);
        // Since these are different graffiti instances, a refresh may
        // be needed to see the deletion.
        await expect(graffiti2.get(posted, {}, { session: session1, refresh: true })).rejects.toThrow(
          GraffitiErrorNotFound,
        );
      });

      it("post with duplicate channels", async () => {
        const prepost = randomPostObject();
        const channel = randomString();
        prepost.channels = [channel, ...prepost.channels, channel];
        const output = await graffiti.post<{}>(prepost, session);
        prepost.channels.forEach((c) => expect(output.channels).toContain(c));
        expect(output.channels).toContain(channel);
      });

      it("get accepts a legacy session argument", async () => {
        const object = await graffiti.post<{}>(
          { ...randomPostObject(), allowed: [] },
          session,
        );
        expect(await graffiti.get(object.url, {}, session)).toEqual(object);
        await graffiti.delete(object.url, session);
      });

      it("sizeOf is exact for posted objects and upper bound for partial objects", async () => {
        const channel = randomString();
        const draft = {
          value: { nested: [new Blob([new Uint8Array(256)]), 1.5, "é"] },
          channels: [channel, channel],
          allowed: [session2.actor, session.actor],
        };

        // Adding the session tightens the estimate
        const estimateWithoutSession =
          await graffiti.sizeOf(draft, null);
        const estimateWithSession =
          await graffiti.sizeOf(draft, session);
        expect(estimateWithSession).toBeLessThanOrEqual(estimateWithoutSession);

        const posted = await graffiti.post<{}>(draft, session);
        try {
          const size = (await graffitiToCBOR(posted)).byteLength;

          // The estimated size from the partial object
          // upper bounds the actual size of the posted object.
          expect(size).toBeLessThanOrEqual(estimateWithoutSession);

          // The size of the posted object is exactly the size
          // of the CBOR representation.
          expect(await graffiti.sizeOf(posted)).toBe(size);

          // The size of an object reflects its masking
          const masked = await graffiti.get(posted, {}, { session: session2 });
          expect(await graffiti.sizeOf(masked, session)).toBe((await graffitiToCBOR(masked)).byteLength);
        } finally {
          await graffiti.delete(posted, session);
        }
      });

      it.each(["public", "private"])("maxSize filters %s objects by size", async visibility => {
        const posted = await graffiti.post<{}>({
          value: { data: new Blob(["hello"]) },
          channels: [randomString()],
          allowed: visibility === "private" ? [session2.actor, session.actor] : null,
        }, session);
        try {
          const visible = await graffiti.get(posted, {}, { session: session2 });
          const size = await graffiti.sizeOf(visible);

          // Size limits should apply whether or not the object
          // is cached for consistency.
          for (const refresh of [false, true]) {
            const options = { session: session2, refresh, maxSize: size };

            // Getting the object with a (just) smaller size limit should fail
            await expect(graffiti.get(posted, {}, { ...options, maxSize: size - 1 }))
              .rejects.toThrow(GraffitiErrorNotFound);

            // Getting the object with the exact size limit should still succeed
            expect(await graffiti.get(posted, {}, options)).toEqual(visible);
          }

          // Getting the object unmasked will be too large
          await expect(graffiti.get(posted, {}, { session, maxSize: size })).rejects.toThrow(GraffitiErrorNotFound);

          // If we try and fetch the object without a session,
          // we get Not Found. Therefore maxSize: 0, does not
          // inadvertently reveal the existence of any object.
          await expect(graffiti.get(posted, {}, { maxSize: 0 })).rejects.toThrow(GraffitiErrorNotFound);
        } finally {
          await graffiti.delete(posted, session);
        }
      });
    },
  );
};
