import { describe, expect, test } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorInvalidSchema,
  type GraffitiObjectBase,
} from "@graffiti-garden/api";
import { mergeInboxStreams } from "../../../src/announcements/discovery/index.js";

const inboxEndpoint = "https://example.test/inbox";
const channel = "discovery-prefetch";
const object: GraffitiObjectBase = {
  url: "graffiti:example",
  actor: "did:example:actor",
  channels: [channel],
  value: { text: "First result" },
};

// While the caller handles one inbox's result, the other inbox can fail.
function concurrentInboxes(error: Error) {
  const pending = Promise.withResolvers<void>();
  async function* available() {
    yield { object };
  }
  async function* unavailable(): AsyncGenerator<never, void> {
    await pending.promise;
    throw error;
  }

  const stream = mergeInboxStreams(
    [
      { origin: "https://example.test/other", messages: available() },
      { origin: inboxEndpoint, messages: unavailable() },
    ],
    () => {},
  );
  return { stream, fail: pending.resolve };
}

describe("Discovery prefetch", () => {
  test("closing a busy inbox does not wait for a blocked inbox", async () => {
    const unblock = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    let reads = 0;

    async function* busy() {
      for (;;) yield { number: ++reads };
    }
    async function* blocked(): AsyncGenerator<never, void> {
      try {
        await unblock.promise;
      } finally {
        stopped.resolve();
      }
    }

    const stream = mergeInboxStreams(
      [
        { origin: "busy", messages: busy() },
        { origin: "blocked", messages: blocked() },
      ],
      () => {},
    );
    try {
      for (let number = 1; number <= 100; number++)
        expect((await stream.next()).value).toEqual({ number });
      await stream.return();
    } finally {
      unblock.resolve();
    }
    await stopped.promise;
  });

  test.each(
    [
      new GraffitiErrorCursorExpired("Cursor expired during discovery"),
      new GraffitiErrorInvalidSchema("Invalid schema"),
    ].flatMap((error) => ["resume", "close"].map((action) => ({ error, action }))),
  )(
    "handles a prefetched $error.name when the caller chooses to $action",
    async ({ error, action }) => {
      const { stream, fail } = concurrentInboxes(error);
      try {
        expect((await stream.next()).value).toEqual({ object });
        fail();
        // Vitest must not see an unhandled rejection, even if the app stops.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (action === "resume") {
          await expect(stream.next()).rejects.toBe(error);
        }
      } finally {
        await stream.return();
      }
    },
  );

  test("keeps ordinary endpoint errors in the discovery stream", async () => {
    const error = new Error("Inbox unavailable");
    const { stream, fail } = concurrentInboxes(error);
    try {
      expect((await stream.next()).value).toEqual({ object });
      fail();
      expect((await stream.next()).value).toEqual({
        error,
        origin: inboxEndpoint,
      });
      expect((await stream.next()).done).toBe(true);
    } finally {
      await stream.return();
    }
  });
});
