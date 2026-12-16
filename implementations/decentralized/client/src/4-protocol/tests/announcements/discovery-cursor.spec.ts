import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorForbidden,
  type GraffitiObjectStream,
  type JSONSchema,
} from "@graffiti-garden/api";
import {
  actor,
  collectDiscovery,
  inboxStream,
  mockSession,
  personalChannel,
  serveMessages,
  ValidationGraffiti,
} from "./discovery-fixture.js";
import { Protocol as GraffitiDecentralized } from "../../index.js";

const inboxEndpoint = "https://example.test/inbox";
const channel = "discovery-cursors";
async function finishDiscovery(stream: GraffitiObjectStream<{}>) {
  while (true) {
    const next = await stream.next();
    if (next.done) return next.value.cursor;
  }
}

describe("Discovery cursors", () => {
  afterEach(() => vi.restoreAllMocks());

  test("snapshots channels and a reactive schema for the stream and its continuation", async () => {
    const graffiti = new ValidationGraffiti();
    const first = await graffiti.announcement("first", undefined, [channel]);
    const next = await graffiti.announcement("next", undefined, [channel]);
    serveMessages(graffiti, [first.message]);
    vi.spyOn(graffiti.buckets, "get")
      .mockResolvedValueOnce(first.bytes)
      .mockResolvedValueOnce(next.bytes);

    const channels = [channel];
    // Reactive frameworks can wrap any nested part of a schema in a proxy.
    const schema = { properties: { value: new Proxy({ required: ["text"] }, {}) } };
    const stream = graffiti.discover<{}>(channels, schema);
    schema.properties.value.required[0] = "another field";
    expect((await stream.next()).value).toEqual({ object: first.object });
    channels[0] = "another channel";
    const cursor = await finishDiscovery(stream);

    graffiti.inboxes.query.mockReturnValueOnce(inboxStream([next.message]));
    const resumed = await collectDiscovery(graffiti.continueDiscover(cursor));
    expect(resumed.entries).toEqual([{ object: next.object }]);
  });

  test("rejects a guest cursor for a signed-in reader before querying any inbox", async () => {
    const graffiti = new ValidationGraffiti();
    serveMessages(graffiti, []);
    const cursor = await finishDiscovery(graffiti.discover([channel], {}));
    mockSession(graffiti);
    graffiti.inboxes.query.mockClear();
    await expect(
      graffiti.continueDiscover(cursor, { actor }).next(),
    ).rejects.toBeInstanceOf(GraffitiErrorForbidden);
    expect(graffiti.inboxes.query).not.toHaveBeenCalled();
  });

  test("keeps the same reader across an in-flight query and its continuation", async () => {
    const graffiti = new ValidationGraffiti();
    mockSession(graffiti);
    const { object, message, bytes } = await graffiti.announcement("first", undefined, [
      channel,
    ]);
    serveMessages(graffiti, [message]);
    vi.spyOn(graffiti.buckets, "get").mockResolvedValue(bytes);

    const session = { actor };
    const client = new GraffitiRuntimeTypes(graffiti);
    const first = collectDiscovery(client.discover([channel], {}, { session }));
    session.actor = "did:web:another.example";

    const { entries, cursor } = await first;
    expect(entries).toEqual([{ object }]);
    const next = await collectDiscovery(client.continueDiscover(cursor, { actor }));
    expect(next.entries).toEqual([]);
  });

  test("resumes each personal and shared inbox with its own cursor and token", async () => {
    const graffiti = new GraffitiDecentralized({
      defaultInboxEndpoints: [inboxEndpoint],
    });
    const actor = "did:web:reader.test";
    const grant = (name: string) => ({
      serviceEndpoint: `https://reader.test/${name}`,
      authorizationEndpoint: "https://reader.test/auth",
      token: `token-for-${name}`,
    });
    const personalInbox = grant("personal");
    const sharedInboxes = [grant("shared-a"), grant("shared-b")];
    vi.spyOn(graffiti.sessions, "resolveSession").mockReturnValue({
      actor,
      tokens: [],
      servicesByAuthorization: [],
      personalInbox,
      sharedInboxes,
      storageBucket: grant("bucket"),
    });
    const query = vi
      .spyOn(graffiti.inboxes, "query")
      .mockImplementation((endpoint) => inboxStream([], `after-${endpoint}`));

    const cursor = await finishDiscovery(graffiti.discover([channel], {}, { actor }));
    await finishDiscovery(graffiti.continueDiscover(cursor, { actor }));

    const inboxes = [personalInbox, ...sharedInboxes];
    expect(new Set(query.mock.calls.map(([endpoint]) => endpoint))).toEqual(
      new Set(inboxes.map((inbox) => inbox.serviceEndpoint)),
    );
    for (const { serviceEndpoint, token } of inboxes) {
      const requests = query.mock.calls
        .filter(([endpoint]) => endpoint === serviceEndpoint)
        .map(([, request, options]) => ({ request, token: options?.token }));
      const lookup =
        serviceEndpoint === personalInbox.serviceEndpoint
          ? await personalChannel(actor, channel)
          : channel;
      expect(requests).toEqual([
        { request: { channels: [lookup], schema: {} }, token },
        { request: { cursor: `after-${serviceEndpoint}` }, token },
      ]);
    }
  });

  test.each([
    "previous cache version",
    "nested inbox checkpoint",
    "pending reads without an inbox position",
  ])("expires a cursor with %s", async (issue) => {
    const graffiti = new GraffitiDecentralized({
      defaultInboxEndpoints: [inboxEndpoint],
    });
    const query = vi
      .spyOn(graffiti.inboxes, "query")
      .mockImplementation(async function* () {
        return { cursor: "completed" };
      });
    const cursor = JSON.parse(await finishDiscovery(graffiti.discover([channel], {})));
    if (issue === "previous cache version") cursor.protocol--;
    else if (issue === "nested inbox checkpoint") {
      delete cursor.pending;
      cursor.cursors[inboxEndpoint] = JSON.stringify({
        version: cursor.protocol,
        scope: null,
        cursor: "completed",
        pending: [],
      });
    } else {
      delete cursor.cursors[inboxEndpoint];
      cursor.pending[inboxEndpoint] = [
        { id: "pending", url: "graffiti:pending", delay: 1000, retryAt: 0 },
      ];
    }
    query.mockClear();
    await expect(
      finishDiscovery(
        graffiti.continueDiscover(JSON.stringify(cursor), { refresh: false }),
      ),
    ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
    expect(query).not.toHaveBeenCalled();
  });

  test.each([
    { schema: { properties: { value: { required: ["text"] } } } },
    { schema: { allOf: [{ properties: { value: { required: ["text"] } } }] } },
    {
      schema: { anyOf: [{ properties: { actor: { const: actor } } }, { not: false }] },
    },
    { schema: false },
    { schema: true },
  ])("retries a failed inbox with the original schema $schema", async ({ schema }) => {
    const graffiti = new GraffitiDecentralized({
      defaultInboxEndpoints: [inboxEndpoint],
    });
    const failure = new Error("Inbox unavailable");
    const query = vi
      .spyOn(graffiti.inboxes, "query")
      .mockImplementationOnce(() => {
        throw failure;
      })
      .mockImplementation(async function* () {
        return { cursor: "completed" };
      });

    const initial = graffiti.discover<JSONSchema>([channel], schema);
    expect((await initial.next()).value).toEqual({
      error: failure,
      origin: inboxEndpoint,
    });
    const cursor = await finishDiscovery(initial);
    await finishDiscovery(graffiti.continueDiscover(cursor));

    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith(
      inboxEndpoint,
      { channels: [channel], schema },
      { refresh: true },
    );
    expect(JSON.parse(cursor).schema).toEqual(schema);
  });

  test.each([
    { checkpoint: "missing", cursors: {} },
    { checkpoint: "present", cursors: { [inboxEndpoint]: "previous" } },
  ])(
    "expires a cursor without a schema even when its checkpoint is $checkpoint",
    async ({ cursors }) => {
      const graffiti = new GraffitiDecentralized({
        defaultInboxEndpoints: [inboxEndpoint],
      });
      const query = vi
        .spyOn(graffiti.inboxes, "query")
        .mockImplementation(async function* () {
          return { cursor: "unfiltered" };
        });
      const legacyCursor = JSON.stringify({ channels: [channel], cursors });

      await expect(
        finishDiscovery(graffiti.continueDiscover(legacyCursor)),
      ).rejects.toBeInstanceOf(GraffitiErrorCursorExpired);
      expect(query).not.toHaveBeenCalled();
    },
  );
});
