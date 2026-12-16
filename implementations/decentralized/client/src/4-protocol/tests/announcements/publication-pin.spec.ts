import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";
import { personalChannel } from "./discovery-fixture.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Protocol as GraffitiDecentralized } from "../../index.js";
import { Inboxes } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import {
  decentralizedSharedInbox,
  decentralizedTestUsers,
} from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";

const actor = "did:web:author.test";
const personal = "https://example.test/personal";
const shared = "https://example.test/shared";
const bucket = "https://example.test/bucket";

class PublicationGraffiti extends GraffitiDecentralized {
  get services() {
    return {
      inboxes: this.inboxes,
      buckets: this.buckets,
      sessions: this.sessions,
      dids: this.dids,
    };
  }
}

function setup(endpoints = [shared]) {
  const graffiti = new PublicationGraffiti({ defaultInboxEndpoints: [] });
  const service = {
    token: "token",
    authorizationEndpoint: "https://example.test/auth",
  };
  vi.spyOn(graffiti.services.sessions, "resolveSession").mockReturnValue({
    actor,
    tokens: [],
    servicesByAuthorization: [],
    personalInbox: { ...service, serviceEndpoint: personal },
    sharedInboxes: endpoints.map((serviceEndpoint) => ({
      ...service,
      serviceEndpoint,
    })),
    storageBucket: { ...service, serviceEndpoint: bucket },
  });
  const { inboxes } = graffiti;
  const send = vi
    .spyOn(inboxes, "send")
    .mockImplementation(async (endpoint) => endpoint);
  const pin = vi.spyOn(inboxes, "pin").mockResolvedValue();
  const unpin = vi.spyOn(inboxes, "unpin").mockResolvedValue();
  const put = vi.spyOn(graffiti.services.buckets, "put").mockResolvedValue();
  const remove = vi.spyOn(graffiti.services.buckets, "delete").mockResolvedValue();
  return { graffiti, send, pin, unpin, put, remove };
}

describe("Publication pins", () => {
  afterEach(() => vi.restoreAllMocks());

  test("sends the object URL and stored byte length to each inbox", async () => {
    const { graffiti, send, put } = setup();
    const channels = ["quiet"];
    const object = await graffiti.post<{}>({ value: {}, channels }, { actor });
    expect(send.mock.calls.map(([endpoint]) => endpoint)).toEqual([personal, shared]);
    const size = put.mock.calls[0][2].byteLength;
    for (const [endpoint, index, payload] of send.mock.calls) {
      const reference = graffiti.inboxPayloadEncoder.decode(payload);
      expect(reference).toMatchObject({ objectUrl: object.url, record: { size } });
      if (endpoint === shared) {
        expect(index).toEqual(object);
        expect(reference.record).not.toHaveProperty("channels");
      } else {
        expect(index).toEqual({
          ...object,
          channels: [await personalChannel(actor, channels[0])],
        });
        expect(reference.record).toHaveProperty("channels", channels);
      }
    }
  });

  test("an expired pin target cannot roll back a successful publication", async () => {
    const { graffiti, pin, unpin, remove } = setup();
    const missing = new GraffitiErrorNotFound("Expired announcement");
    pin.mockRestore();
    const remote = vi.spyOn(Inboxes.prototype, "pin").mockRejectedValue(missing);
    await expect(
      graffiti.post({ value: {}, channels: [] }, { actor }),
    ).resolves.toMatchObject({ actor });
    await vi.waitFor(() => expect(remote).toHaveBeenCalledTimes(2));
    expect(remove).not.toHaveBeenCalled();
    expect(unpin).not.toHaveBeenCalled();
  });

  test.each(["public", "private"])(
    "an interrupted author send cannot expose a %s post even if rollback fails",
    async (audience) => {
      const { graffiti, send, pin, remove } = setup();
      const recipient = "did:web:recipient.test";
      vi.spyOn(graffiti.dids, "resolve").mockResolvedValue({
        id: recipient,
        service: [
          {
            id: "#graffitiPersonalInbox",
            type: "GraffitiInbox",
            serviceEndpoint: "https://recipient.test/inbox",
          },
        ],
      });
      const outage = new Error("Personal inbox offline");
      send.mockImplementation(async (endpoint) => {
        if (endpoint === personal) throw outage;
        return endpoint;
      });
      remove.mockRejectedValueOnce(new Error("Bucket offline"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const draft = {
        channels: ["garden"],
        value: {},
        allowed: audience === "private" ? [recipient] : undefined,
      };
      await expect(graffiti.post(draft, { actor })).rejects.toBe(outage);
      expect(remove).toHaveBeenCalledOnce();
      expect(send.mock.calls.map(([endpoint]) => endpoint)).toEqual([personal]);
      expect(pin).not.toHaveBeenCalled();
    },
  );

  test.each(["object", "media"])(
    "publishes a %s without waiting for either remote pin",
    async (kind) => {
      const { graffiti, pin, unpin, put, remove } = setup();
      pin.mockRestore();
      const stalled = Promise.withResolvers<void>();
      const requests = vi
        .spyOn(Inboxes.prototype, "pin")
        .mockReturnValue(stalled.promise);
      try {
        if (kind === "object")
          await graffiti.post({ value: {}, channels: [] }, { actor });
        else await graffiti.postMedia({ data: new Blob(["media"]) }, { actor });
        await vi.waitFor(() => expect(requests).toHaveBeenCalledTimes(2));
        expect(requests).toHaveBeenCalledWith(personal, personal, "token");
        expect(requests).toHaveBeenCalledWith(shared, shared, "token");
        expect(put).toHaveBeenCalledTimes(kind === "media" ? 2 : 1);
        expect(remove).not.toHaveBeenCalled();
        expect(unpin).not.toHaveBeenCalled();
      } finally {
        stalled.resolve();
      }
    },
  );

  test("publishes to every shared inbox and retains just the successes", async () => {
    const offline = "https://example.test/offline";
    const { graffiti, send, pin, remove } = setup([offline, shared]);
    send.mockImplementation(async (endpoint) => {
      if (endpoint === offline) throw new Error("Unavailable");
      return endpoint;
    });
    await graffiti.post({ value: {}, channels: [] }, { actor });
    expect(send.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      personal,
      offline,
      shared,
    ]);
    expect(pin.mock.calls).toEqual([
      [personal, personal, "token"],
      [shared, shared, "token"],
    ]);
    expect(remove).not.toHaveBeenCalled();
  });

  test("a public post needs at least one successful shared send", async () => {
    const { graffiti, send, pin, remove } = setup([
      shared,
      "https://example.test/other",
    ]);
    send.mockResolvedValueOnce("personal").mockRejectedValue(new Error("Offline"));
    await expect(graffiti.post({ value: {}, channels: [] }, { actor })).rejects.toThrow(
      "Offline",
    );
    expect(send).toHaveBeenCalledTimes(3);
    expect(remove).toHaveBeenCalledOnce();
    expect(pin).not.toHaveBeenCalled();
  });

  test.each([shared, personal])(
    "a failed required send to %s cleans up storage before pinning",
    async (endpoint) => {
      const { graffiti, send, pin, put, remove } = setup();
      const failure = new Error("Send failed");
      send.mockImplementation(async (target) => {
        if (target === endpoint) throw failure;
        return target;
      });
      await expect(graffiti.post({ value: {}, channels: [] }, { actor })).rejects.toBe(
        failure,
      );
      expect(pin).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledWith(bucket, put.mock.calls[0][1], "token");
    },
  );

  test("delivers to a recipient while another recipient's inbox lookup is pending", async () => {
    const { graffiti, send } = setup();
    const slow = "did:web:slow.test";
    const bob = "did:web:bob.test";
    const bobInbox = "https://bob.test/inbox";
    const lookup = Promise.withResolvers<never>();
    vi.spyOn(graffiti.dids, "resolve").mockImplementation(async (recipient) => {
      if (recipient === slow) return lookup.promise;
      return {
        id: bob,
        service: [
          {
            id: "#graffitiPersonalInbox",
            type: "GraffitiInbox",
            serviceEndpoint: bobInbox,
          },
        ],
      };
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const posting = graffiti.post(
      { value: {}, channels: [], allowed: [slow, bob] },
      { actor },
    );
    try {
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith(
          bobInbox,
          expect.objectContaining({ allowed: [bob] }),
          expect.any(Uint8Array),
        ),
      );
    } finally {
      lookup.reject(new Error("Recipient lookup failed"));
    }
    await expect(posting).resolves.toMatchObject({ actor });
  });

  test("recipient delivery remains best effort and never uses the author's pin credentials", async () => {
    const { graffiti, send, pin } = setup();
    const recipient = "did:web:recipient.test";
    const inbox = "https://recipient.test/inbox";
    vi.spyOn(graffiti.services.dids, "resolve").mockResolvedValue({
      id: recipient,
      service: [
        {
          id: "#graffitiPersonalInbox",
          type: "GraffitiInbox",
          serviceEndpoint: inbox,
        },
      ],
    });
    send.mockImplementation(async (endpoint) => {
      if (endpoint === inbox) throw new Error("Recipient offline");
      return endpoint;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const channels = ["private-channel"];
    await expect(
      graffiti.post({ value: {}, channels, allowed: [recipient] }, { actor }),
    ).resolves.toMatchObject({ actor });
    expect(send).toHaveBeenCalledWith(
      inbox,
      expect.objectContaining({
        channels: [await personalChannel(recipient, channels[0])],
        allowed: [recipient],
      }),
      expect.any(Uint8Array),
    );
    expect(pin.mock.calls).toEqual([[personal, personal, "token"]]);
  });
});

describe("Publication pin policy", () => {
  const { sessions, environment } = useProtocolTestEnvironment();

  test("a failed author deletion hint does not suppress the other hints", async () => {
    const [author] = sessions;
    const writer = createGraffiti();
    const post = await writer.post(
      { value: {}, channels: [crypto.randomUUID()] },
      author,
    );
    const endpoint = decentralizedTestUsers[0].inboxEndpoint;
    const send = vi
      .spyOn(Inboxes.prototype, "send")
      .mockRejectedValueOnce(new Error("Personal inbox offline"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(writer.delete(post, author)).resolves.toEqual(post);
      expect(send.mock.calls.map(([target]) => target)).toEqual([
        endpoint,
        decentralizedSharedInbox,
      ]);
    } finally {
      send.mockRestore();
      log.mockRestore();
    }
  });

  test.each([false, true])(
    "sponsors author inboxes before recipient validation (private: %s)",
    async (privateObject) => {
      const [author, recipient] = sessions;
      const writer = createGraffiti();
      const object = await writer.post(
        {
          value: {},
          channels: [crypto.randomUUID()],
          ...(privateObject ? { allowed: [author.actor, recipient.actor] } : {}),
        },
        author,
      );
      const pins = async () =>
        (await environment.inboxMessagesFor(object.url))
          .filter((row) => row.sponsor !== null)
          .map(({ owner, sponsor }) => ({ owner, sponsor }));
      const sponsor = decentralizedTestUsers[0].accountId;
      await expect
        .poll(pins)
        .toEqual([
          ...(!privateObject ? [{ owner: 0, sponsor }] : []),
          { owner: sponsor, sponsor },
        ]);
      // The complete author copy is enough, even when the author is allowed.
      // An extra recipient copy would have only one ticket for the full list.
      expect(
        (await environment.inboxMessagesFor(object.url)).filter(
          (row) => row.owner === sponsor,
        ),
      ).toHaveLength(1);
      // Existing reads/deletion still use the current announcement format.
      expect((await writer.get(object.url, {}, { session: author })).url).toBe(
        object.url,
      );
      if (privateObject) {
        // Delivery itself is anonymous. The recipient sponsors its own entry
        // only after verifying the object and its private access ticket.
        // Skipping the author must preserve this recipient's ticket index.
        expect(
          (await createGraffiti().get(object.url, {}, { session: recipient })).url,
        ).toBe(object.url);
        const recipientId = decentralizedTestUsers[1].accountId;
        await expect.poll(pins).toEqual([
          { owner: sponsor, sponsor },
          { owner: recipientId, sponsor: recipientId },
        ]);
      }
      const pin = vi.spyOn(Inboxes.prototype, "pin");
      try {
        await writer.delete(object, author);
        // Authors send deletion announcements without sponsoring them either.
        expect(pin).not.toHaveBeenCalled();
      } finally {
        pin.mockRestore();
      }
    },
  );
});
