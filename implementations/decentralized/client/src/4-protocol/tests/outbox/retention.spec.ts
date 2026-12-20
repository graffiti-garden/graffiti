import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { mockCacheStorage } from "../../../0-shared/tests/mock-cache-storage.js";
import { decentralizedSharedInbox as shared } from "../../../1-services/src/common/custom-cloudflare/tests/environment.js";
import { Inboxes as Transport } from "../../../1-services/src/inboxes/custom-cloudflare/index.js";
import { PinQueue } from "../../../1-services/src/inboxes/pins.js";
import { Protocol } from "../../index.js";
import { createGraffiti, useProtocolTestEnvironment } from "../environment.js";

const { sessions, environment } = useProtocolTestEnvironment();

beforeEach(() => {
  mockCacheStorage();
});
afterEach(() => vi.unstubAllGlobals());

const client = () =>
  new Protocol({
    defaultInboxEndpoints: [shared],
    gracePeriod: 60_000,
  });

async function pinned(url: string) {
  const messages = await environment.inboxMessagesFor(url);
  return messages.filter((message) => message.sponsor !== null).length;
}

test("a retention request rejected by the inbox cannot roll back a post or hide a read", async () => {
  const [alice, bob] = sessions;
  const writer = client(),
    reader = client();
  const failure = new Error("Unable to queue retention");
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warnings.mockRestore());
  const pin = vi.spyOn(writer.inboxes, "pin").mockRejectedValue(failure);
  const retain = vi.spyOn(reader.inboxes, "pin").mockRejectedValue(failure);
  const post = await writer.post(
    { value: {}, channels: [], allowed: [bob.actor] },
    alice,
  );
  await writer.flush(post.url, alice);
  expect(pin).toHaveBeenCalledOnce();
  expect(await reader.get(post, {}, bob)).toMatchObject({ url: post.url });
  expect(retain).toHaveBeenCalledOnce();
  expect(await createGraffiti().get(post, {}, alice)).toEqual(post);
});

test("flush confirms delivery without waiting for a remote pin", async () => {
  const [alice] = sessions;
  const writer = client();
  const gate = Promise.withResolvers<void>();
  const pin = Transport.prototype.pin;
  const stalled = vi
    .spyOn(Transport.prototype, "pin")
    .mockImplementation(async function (this: Transport, ...args) {
      await gate.promise;
      return pin.apply(this, args);
    });
  onTestFinished(() => stalled.mockRestore());
  const post = await writer.post({ value: {}, channels: [] }, alice);
  try {
    await writer.flush(post.url, alice);
    await vi.waitFor(() => expect(stalled).toHaveBeenCalledTimes(2));
    expect(await pinned(post.url)).toBe(0);
    expect(await createGraffiti().get(post, {})).toMatchObject({ url: post.url });
  } finally {
    gate.resolve();
  }
  await vi.waitFor(async () => expect(await pinned(post.url)).toBe(2));
});

test("an authenticated read after reload resumes pins even for unrelated messages", async () => {
  const [alice] = sessions;
  // Close the page before the batch timer can dispatch the local requests.
  const paused = vi.spyOn(PinQueue.prototype, "resume").mockImplementation(() => {});
  onTestFinished(() => paused.mockRestore());
  const writer = client();
  const post = await writer.post({ value: {}, channels: [] }, alice);
  await writer.flush(post.url, alice);
  expect(await pinned(post.url)).toBe(0);
  paused.mockRestore();

  await Array.fromAsync(createGraffiti().discover([crypto.randomUUID()], {}, alice));
  await vi.waitFor(async () => expect(await pinned(post.url)).toBe(2));
});
