import { expect, test } from "vitest";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import {
  collectDiscovery,
  inboxPayloads,
  personalChannel,
} from "./discovery-fixture.js";
import { Inboxes } from "../../../1-services/src/index.js";
import { decentralizedTestUsers } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";

const { sessions } = useProtocolTestEnvironment();

test("personal exports preserve only masked channel identifiers across devices", async () => {
  const [author, recipient] = sessions;
  const [sender, receiver] = decentralizedTestUsers;
  const channels = [crypto.randomUUID(), crypto.randomUUID()];
  const allowed = [author.actor, recipient.actor];
  const object = await createGraffiti().post(
    { value: { type: "note" }, channels, allowed },
    author,
  );

  const device = createGraffiti();
  const inboxes = new Inboxes();
  const storageReferences = [];
  for (const [i, owner] of [sender, receiver].entries()) {
    const { inboxEndpoint, token } = owner;
    const entries = await Array.fromAsync(inboxes.export(inboxEndpoint, token));
    const entry = entries.find(
      ({ payload }) => inboxPayloads.decode(payload).objectUrl === object.url,
    );
    if (!entry) throw new Error("Missing personal copy");
    expect(entry.channels).toEqual(
      await Promise.all(
        channels.map((channel) => personalChannel(sessions[i].actor, channel)),
      ),
    );
    expect(entry).not.toHaveProperty("index");
    const payload = inboxPayloads.decode(entry.payload);
    storageReferences.push(payload.storageReference);
    if (i === 0) {
      expect(payload.channels).toEqual(channels);
      expect(payload.allowed).toEqual(
        allowed.map((actor) => ({ actor, ticket: expect.any(Uint8Array) })),
      );
    } else {
      expect(payload).not.toHaveProperty("channels");
      expect(payload.allowed).toEqual({
        actor: recipient.actor,
        ticket: expect.any(Uint8Array),
        index: 1,
      });
    }
    expect(
      await Array.fromAsync(
        inboxes.query(inboxEndpoint, { channels, schema: {} }, { token }),
      ),
    ).toEqual([]);
  }

  expect(storageReferences[0]).toEqual({
    key: expect.any(String),
    size: expect.any(Number),
  });
  expect(storageReferences[1]).toEqual(storageReferences[0]);

  const found = await collectDiscovery(device.discover([channels[1]], {}, recipient));
  expect(found.entries).toEqual([
    { object: { ...object, channels: [channels[1]], allowed: [recipient.actor] } },
  ]);
  await createGraffiti().delete(object.url, author);
});

test("channel schemas see all of the author's channels and only a guest's queried channels", async () => {
  const graffiti = createGraffiti();
  const [author] = sessions;
  const garden = crypto.randomUUID();
  const kitchen = crypto.randomUUID();
  const posted = await graffiti.post(
    { value: {}, channels: [garden, kitchen] },
    author,
  );

  // The author can match a channel outside the query. The guest cannot.
  const hasKitchen = {
    properties: { channels: { contains: { const: kitchen } } },
  } as const;
  const singleChannel = {
    properties: { channels: { minItems: 1, maxItems: 1 } },
  } as const;
  const discover = (
    schema: typeof hasKitchen | typeof singleChannel,
    session?: typeof author,
  ) => collectDiscovery(graffiti.discover<{}>([garden], schema, { session }));
  expect((await discover(hasKitchen, author)).entries).toEqual([{ object: posted }]);
  expect((await discover(hasKitchen)).entries).toEqual([]);
  expect((await discover(singleChannel, author)).entries).toEqual([]);
  expect((await discover(singleChannel)).entries).toEqual([
    { object: { ...posted, channels: [garden] } },
  ]);
});

test("a recipient's channel filter applies to new announcements and their tombstones on continuation", async () => {
  const graffiti = createGraffiti();
  const [author, recipient] = sessions;
  const garden = crypto.randomUUID();
  const kitchen = crypto.randomUUID();
  const schema = {
    properties: {
      value: { required: ["note"] },
      allowed: { maxItems: 1 },
    },
    required: ["allowed"],
    allOf: [
      { properties: { channels: { contains: { const: garden } } } },
      { not: { properties: { channels: { contains: { const: kitchen } } } } },
    ],
  } as const;
  const first = await collectDiscovery(
    graffiti.discover<{}>([garden], schema, recipient),
  );
  expect(first.entries).toEqual([]);

  const posted = await graffiti.post(
    {
      value: { note: "A private note" },
      channels: [garden, kitchen],
      allowed: [recipient.actor, author.actor],
    },
    author,
  );
  const visible = { ...posted, channels: [garden], allowed: [recipient.actor] };
  const next = await collectDiscovery(
    graffiti.continueDiscover<{}>(first.cursor, recipient),
  );
  expect(next.entries).toEqual([{ object: visible }]);

  await graffiti.delete(posted.url, author);
  const last = await collectDiscovery(
    graffiti.continueDiscover<{}>(next.cursor, recipient),
  );
  expect(last.entries).toEqual([{ tombstone: true, object: visible }]);
});
