import { decode as dagCborDecode } from "@ipld/dag-cbor";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { GraffitiSession } from "@graffiti-garden/api";
import { GraffitiDecentralized } from "./5-graffiti";
import { Inboxes } from "../1-services/4-inboxes";
import { decentralizedTestUsers, type DecentralizedTestEnvironment } from "../../test/environment";

const actor = "did:web:author.test";
const personal = "https://example.test/personal";
const shared = "https://example.test/shared";
const bucket = "https://example.test/bucket";

class PublicationGraffiti extends GraffitiDecentralized {
  get services() {
    return { inboxes: this.inboxes, buckets: this.storageBuckets, sessions: this.sessions, dids: this.dids };
  }
}

function setup() {
  const graffiti = new PublicationGraffiti({ defaultInboxEndpoints: [] });
  const service = { token: "token", authorizationEndpoint: "https://example.test/auth" };
  vi.spyOn(graffiti.services.sessions, "resolveSession").mockReturnValue({
    actor, tokens: [], servicesByAuthorization: [],
    personalInbox: { ...service, serviceEndpoint: personal },
    sharedInboxes: [{ ...service, serviceEndpoint: shared }],
    storageBucket: { ...service, serviceEndpoint: bucket },
  });
  const send = vi.spyOn(graffiti.services.inboxes, "send").mockImplementation(async endpoint => endpoint);
  const pin = vi.spyOn(graffiti.services.inboxes, "pin").mockResolvedValue();
  const unpin = vi.spyOn(graffiti.services.inboxes, "unpin").mockResolvedValue();
  const put = vi.spyOn(graffiti.services.buckets, "put").mockResolvedValue();
  const remove = vi.spyOn(graffiti.services.buckets, "delete").mockResolvedValue();
  return { graffiti, send, pin, unpin, put, remove };
}

export function publicationPinTests() {
  describe("Publication pins", () => {
    afterEach(() => vi.restoreAllMocks());

    test("each shared announcement has exactly one independent route", async () => {
      const { graffiti, send } = setup();
      const object = await graffiti.post({ value: {}, channels: ["first", "second"] }, { actor });
      const announcements = send.mock.calls.filter(([endpoint]) => endpoint === shared).map(([, m]) => m);
      expect(announcements).toHaveLength(3);
      expect(announcements.every(m => m.t.length === 1 && m.o.channels.length === 0)).toBe(true);
      expect(announcements[0].t).toEqual([new TextEncoder().encode(object.url)]);
      expect(announcements[1].t).not.toEqual(announcements[2].t);
    });

    test("recipient copies omit ticket indices and use recipient-scoped routing", async () => {
      const { graffiti, send } = setup();
      const allowed = ["did:web:first.test", "did:web:second.test"];
      vi.spyOn(graffiti.services.dids, "resolve").mockImplementation(async id => ({
        id, service: [{ id: "#graffitiPersonalInbox", type: "GraffitiInbox", serviceEndpoint: "https://recipient.test/inbox" }],
      }));
      await graffiti.post({ value: {}, channels: ["channel"], allowed }, { actor });
      const recipients = send.mock.calls.filter(([endpoint]) => endpoint === "https://recipient.test/inbox").map(([, m]) => m);
      expect(recipients).toHaveLength(2);
      expect(recipients[0].t[1]).not.toEqual(recipients[1].t[1]);
      for (const m of recipients) {
        expect(m.o.channels).toEqual([]);
        expect(dagCborDecode(m.m)).toHaveProperty("a");
        expect(dagCborDecode(m.m)).not.toHaveProperty("i");
      }
    });

    test("waits for both shared and personal pins before publishing", async () => {
      const { graffiti, pin, unpin, remove } = setup();
      let finishPersonal!: () => void;
      pin.mockImplementation(async endpoint => {
        if (endpoint === personal) await new Promise<void>(resolve => { finishPersonal = resolve; });
      });
      const pending = graffiti.post({ value: {}, channels: [] }, { actor });
      let complete = false;
      void pending.then(() => { complete = true; }, () => { complete = true; });
      try {
        await vi.waitFor(() => expect(finishPersonal).toBeDefined());
        expect(pin).toHaveBeenCalledWith(shared, [shared], "token");
        expect(pin).toHaveBeenCalledWith(personal, [personal], "token");
        expect(complete).toBe(false);
      } finally { finishPersonal?.(); }
      await expect(pending).resolves.toMatchObject({ actor });
      expect(unpin).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });

    test.each(["object", "media"])("settles all pins before rolling back failed %s publication", async kind => {
      const { graffiti, pin, unpin, put, remove } = setup();
      const failure = new Error("Pin response lost");
      let finishShared!: () => void;
      pin.mockImplementation(async endpoint => {
        if (endpoint === personal) throw failure;
        await new Promise<void>(resolve => { finishShared = resolve; });
      });
      // Cleanup is best effort: one failed unpin/delete must not prevent the
      // other cleanup attempts or replace the original publication error.
      unpin.mockRejectedValueOnce(new Error("Unpin offline"));
      remove.mockRejectedValueOnce(new Error("Delete offline"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const pending = kind === "object"
        ? graffiti.post({ value: {}, channels: [] }, { actor })
        : graffiti.postMedia({ data: new Blob(["media"]) }, { actor });
      const rejected = expect(pending).rejects.toBe(failure);
      try {
        await vi.waitFor(() => expect(pin).toHaveBeenCalledTimes(2));
        // A late successful pin must finish before any compensating unpin.
        expect(unpin).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
      } finally { finishShared?.(); }
      await rejected;
      // Also unpin the failed request: its response may have been lost after
      // the server created the pin. Media has both raw bytes and a descriptor.
      expect(unpin).toHaveBeenCalledWith(shared, [shared], "token");
      expect(unpin).toHaveBeenCalledWith(personal, [personal], "token");
      expect(put).toHaveBeenCalledTimes(kind === "media" ? 2 : 1);
      expect(remove.mock.calls.map(([, key]) => key).sort()).toEqual(put.mock.calls.map(([, key]) => key).sort());
    });

    test.each([shared, personal])("a failed required send to %s cleans up storage before pinning", async endpoint => {
      const { graffiti, send, pin, put, remove } = setup();
      const failure = new Error("Send failed");
      send.mockImplementation(async target => {
        if (target === endpoint) throw failure;
        return target;
      });
      await expect(graffiti.post({ value: {}, channels: [] }, { actor })).rejects.toBe(failure);
      expect(pin).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledWith(bucket, put.mock.calls[0][1], "token");
    });

    test("recipient delivery remains best effort and never uses the author's pin credentials", async () => {
      const { graffiti, send, pin } = setup();
      const recipient = "did:web:recipient.test";
      const inbox = "https://recipient.test/inbox";
      vi.spyOn(graffiti.services.dids, "resolve").mockResolvedValue({
        id: recipient, service: [{ id: "#graffitiPersonalInbox", type: "GraffitiInbox", serviceEndpoint: inbox }],
      });
      send.mockImplementation(async endpoint => {
        if (endpoint === inbox) throw new Error("Recipient offline");
        return endpoint;
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(graffiti.post({ value: {}, channels: [], allowed: [recipient] }, { actor })).resolves.toMatchObject({ actor });
      expect(send).toHaveBeenCalledWith(inbox, expect.any(Object));
      expect(pin.mock.calls).toEqual([[personal, [personal], "token"]]);
    });
  });
}

export function publicationPinIntegrationTests(
  environment: DecentralizedTestEnvironment,
  useGraffiti: () => GraffitiDecentralized,
  sessions: () => GraffitiSession[],
) {
  describe("Publication pin policy", () => {
    test.each([false, true])("sponsors author inboxes before recipient validation (private: %s)", async privateObject => {
      const [author, recipient] = sessions();
      const writer = useGraffiti();
      const object = await writer.post({
        value: {}, channels: [crypto.randomUUID()],
        ...(privateObject ? { allowed: [author.actor, recipient.actor] } : {}),
      }, author);
      const db = await environment.database();
      const pins = () => db.prepare(`
        SELECT i.account_id AS owner, p.account_id AS sponsor
        FROM inbox_message_pins p JOIN inbox_messages m ON m.message_seq = p.message_seq
        JOIN inboxes i ON i.inbox_seq = m.inbox_seq
        WHERE json_extract(m.object, '$.url') = ? ORDER BY owner
      `).bind(object.url).all<{ owner: number; sponsor: number }>();
      const sponsor = decentralizedTestUsers[0].accountId;
      expect((await pins()).results).toEqual([
        ...(!privateObject ? [{ owner: 0, sponsor }, { owner: 0, sponsor }] : []),
        { owner: sponsor, sponsor },
      ]);
      // The complete author copy is enough, even when the author is allowed.
      // An extra recipient copy would have only one ticket for the full list.
      const authorMessages = await db.prepare(`
        SELECT m.message_seq FROM inbox_messages m
        JOIN inboxes i ON i.inbox_seq = m.inbox_seq
        WHERE i.account_id = ? AND json_extract(m.object, '$.url') = ?
      `).bind(sponsor, object.url).all();
      expect(authorMessages.results).toHaveLength(1);
      // Existing reads/deletion still use the current announcement format.
      expect((await writer.get(object.url, {}, { session: author })).url).toBe(object.url);
      if (privateObject) {
        // Delivery itself is anonymous. The recipient sponsors its own entry
        // only after verifying the object and its private access ticket.
        // A single ticket authenticates the recipient without describing their position.
        expect((await useGraffiti().get(object.url, {}, { session: recipient })).url).toBe(object.url);
        const recipientId = decentralizedTestUsers[1].accountId;
        expect((await pins()).results).toEqual([
          { owner: sponsor, sponsor }, { owner: recipientId, sponsor: recipientId },
        ]);
      }
      const pin = vi.spyOn(Inboxes.prototype, "pin");
      try {
        await writer.delete(object, author);
        // Authors send deletion announcements without sponsoring them either.
        expect(pin).not.toHaveBeenCalled();
      } finally { pin.mockRestore(); }
    });
  });
}
