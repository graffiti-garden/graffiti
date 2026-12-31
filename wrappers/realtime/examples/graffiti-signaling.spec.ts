import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GraffitiErrorCursorExpired,
  GraffitiErrorNotFound,
} from "@graffiti-garden/api";
import { localGraffiti } from "../test/graffiti-local.js";
import { GraffitiRelay, PROTOCOL } from "./graffiti-signaling.js";

const session = { actor: "did:example:alice" };

describe("Graffiti signaling", () => {
  const relays: GraffitiRelay[] = [];
  const databases: Awaited<ReturnType<typeof localGraffiti>>[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(relays.splice(0).map((relay) => relay.close()));
    await Promise.all(
      databases.splice(0).map((database) => database.dispose()),
    );
  });

  async function setup() {
    const database = await localGraffiti();
    databases.push(database);
    const { graffiti } = database;
    const report = vi.fn();
    const relay = new GraffitiRelay(graffiti, session, report);
    relays.push(relay);
    return { relay, graffiti, report };
  }

  it("ignores expired/unrelated records and delivers valid signals", async () => {
    const { relay, graffiti, report } = await setup();
    const receive = vi.fn();
    await graffiti.post(
      {
        value: {
          protocol: PROTOCOL,
          payload: "stale",
          expires: new Date(Date.now() - 1).toISOString(),
        },
        channels: ["realtime:root"],
      },
      session,
    );
    await graffiti.post(
      { value: { unrelated: true }, channels: ["realtime:root"] },
      session,
    );
    relay.subscribe(["root"], receive);
    await relay.post(
      {
        protocol: PROTOCOL,
        payload: { peerId: "other" },
        expires: new Date(Date.now() + 60_000).toISOString(),
      },
      ["realtime:root"],
    );
    await vi.waitFor(
      () =>
        expect(receive).toHaveBeenCalledExactlyOnceWith("root", {
          peerId: "other",
        }),
      { timeout: 4000 },
    );
    expect(report).not.toHaveBeenCalled();
  });

  it("resumes discovery after cursor expiry", async () => {
    const { relay, graffiti, report } = await setup();
    const receive = vi.fn();
    await relay.publish("root", "presence");
    relay.subscribe(["root"], receive);
    await vi.waitFor(() =>
      expect(receive).toHaveBeenCalledWith("root", "presence"),
    );
    receive.mockClear();
    graffiti.continueDiscover = async function* () {
      throw new GraffitiErrorCursorExpired();
    };
    await vi.waitFor(
      () => expect(receive).toHaveBeenCalledWith("root", "presence"),
      { timeout: 4000 },
    );
    expect(report).not.toHaveBeenCalled();
  });

  it("reads announcement and personal topics together and routes each signal", async () => {
    const { relay, graffiti, report } = await setup();
    await relay.publish("root", "announcement");
    await relay.publish("self", "offer");
    await relay.publish("someone-else", "unrelated");
    const discover = vi.spyOn(graffiti, "discover");
    const receive = vi.fn();
    relay.subscribe(["root", "self"], receive);
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(2));
    expect(receive).toHaveBeenCalledWith("root", "announcement");
    expect(receive).toHaveBeenCalledWith("self", "offer");
    expect(discover).toHaveBeenCalledExactlyOnceWith(
      ["realtime:root", "realtime:self"], expect.anything(),
    );
    expect(report).not.toHaveBeenCalled();
  });

  it("backs off quiet polling to four seconds, counts read time, and wakes without overlapping polls", async () => {
    const { relay, graffiti } = await setup();
    vi.useFakeTimers();
    const start = Date.now(), starts: number[] = [];
    let active = 0, maximum = 0;
    // Model one second of underlying I/O/backoff; no signaling data is needed.
    const read = async function* () {
      starts.push(Date.now() - start);
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setTimeout(resolve, 1000));
      active--;
      return { cursor: "next" };
    };
    vi.spyOn(graffiti, "discover").mockImplementation(read);
    const continuation = vi.spyOn(graffiti, "continueDiscover").mockImplementation(read);
    relay.subscribe(["root", "self"], () => {});
    await vi.advanceTimersByTimeAsync(11_001);
    expect(starts).toEqual([0, 1001, 3001, 7001, 11_001]);
    relay.wake(); // The poll at 11s is still in flight.
    expect(starts).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1001);
    expect(starts.at(-1)).toBe(12_002);
    expect(maximum).toBe(1);
    expect(continuation.mock.calls.every(args => args.length === 1)).toBe(true);
    await relay.close();
    const count = starts.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(starts).toHaveLength(count);
  });

  it("continues past an individual provider error", async () => {
    const { relay, graffiti, report } = await setup();
    const receive = vi.fn();
    const error = new Error("One provider is unavailable");
    const discover = graffiti.discover.bind(graffiti);
    graffiti.discover = async function* (
      ...args: Parameters<typeof graffiti.discover>
    ) {
      yield { error, origin: "https://offline.example" };
      return yield* discover<{}>(...args);
    } as typeof graffiti.discover;
    await relay.publish("root", "available elsewhere");
    relay.subscribe(["root"], receive);
    await vi.waitFor(() =>
      expect(receive).toHaveBeenCalledWith("root", "available elsewhere"),
    );
    expect(report).toHaveBeenCalledWith(error);
  });

  it("retries when starting discovery fails", async () => {
    const { relay, graffiti, report } = await setup();
    const receive = vi.fn();
    const error = new Error("Network unavailable");
    const discover = graffiti.discover;
    graffiti.discover = () => {
      graffiti.discover = discover;
      throw error;
    };
    await relay.publish("root", "recovered");
    relay.subscribe(["root"], receive);
    await vi.waitFor(
      () => expect(receive).toHaveBeenCalledWith("root", "recovered"),
      { timeout: 7000 },
    );
    expect(report).toHaveBeenCalledWith(error);
  });

  it("reports Graffiti write failures", async () => {
    const { relay, graffiti, report } = await setup();
    const error = new Error("Storage unavailable");
    vi.spyOn(graffiti, "post").mockRejectedValueOnce(error);
    await expect(relay.publish("root", "offer")).rejects.toBe(error);
    expect(report).toHaveBeenCalledWith(error);
  });

  it("does not report a second error when failed flush already discarded the post", async () => {
    const { relay, graffiti, report } = await setup();
    const error = new Error("Publication failed");
    vi.spyOn(graffiti, "flush").mockImplementationOnce(async (url, session) => {
      await graffiti.delete(url, session);
      throw error;
    });
    await expect(relay.publish("root", "offer")).rejects.toBe(error);
    expect(report).toHaveBeenCalledExactlyOnceWith(error);
  });

  it("removes a write that completes after the relay was closed", async () => {
    const { relay, graffiti } = await setup();
    const posted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const post = graffiti.post.bind(graffiti);
    let url = "";
    vi.spyOn(graffiti, "post").mockImplementationOnce(async (...args) => {
      const object = await post(...args);
      url = object.url;
      posted.resolve();
      await release.promise;
      return object;
    });
    const pending = relay.post({ identity: true }, []);
    const rejected = expect(pending).rejects.toThrow("left");
    await posted.promise;
    await relay.close();
    release.resolve();
    await rejected;
    await expect(graffiti.get(url, {}, session)).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  });

  it("finishes an async offer handler before delivering its candidates", async () => {
    const { relay, graffiti, report } = await setup();
    const offer = await relay.post({ protocol: PROTOCOL, payload: "offer", expires: Date.now() + 1000 }, ["realtime:peer"]);
    const candidate = await relay.post({ protocol: PROTOCOL, payload: "candidate", expires: Date.now() + 1000 }, ["realtime:peer"]);
    graffiti.discover = async function* () {
      yield { object: offer };
      yield { object: candidate };
      return { cursor: "unused" };
    } as typeof graffiti.discover;
    const started = Promise.withResolvers<void>();
    const decrypted = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    let ready = false;
    const receive = vi.fn(async (_topic, payload) => {
      if (payload === "offer") {
        started.resolve();
        await decrypted.promise;
        ready = true;
      } else {
        if (!ready) throw new Error("Candidate arrived before the peer existed");
        delivered.resolve();
      }
    });
    const stop = relay.subscribe(["peer"], receive);
    await started.promise;
    // Let all independently scheduled callbacks run while offer processing waits.
    await new Promise(resolve => setTimeout(resolve, 10));
    decrypted.resolve();
    await delivered.promise;
    stop();
    expect(receive).toHaveBeenCalledTimes(2);
    expect(report).not.toHaveBeenCalled();
  });

  it("expires signaling records while retaining identity until leave", async () => {
    const { relay, graffiti } = await setup();
    const signal = await relay.post(
      { payload: "offer" },
      ["realtime:root"],
      50,
    );
    const identity = await relay.post({ kind: "identity" }, []);
    await vi.waitFor(async () => {
      await expect(
        graffiti.get(signal.url, {}, session),
      ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
    });
    expect(await graffiti.get(identity.url, {}, session)).toEqual(identity);
    await relay.close();
    await expect(
      graffiti.get(identity.url, {}, session),
    ).rejects.toBeInstanceOf(GraffitiErrorNotFound);
  });

  it("ignores late results and closes a discovery that was pending when leaving", async () => {
    const { relay, graffiti, report } = await setup();
    const receive = vi.fn();
    const object = await relay.post(
      { protocol: PROTOCOL, payload: "late", expires: Date.now() + 1000 },
      ["realtime:root"],
    );
    const pending = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    graffiti.discover = async function* () {
      try {
        await pending.promise;
        yield { object };
        return { cursor: "unused" };
      } finally {
        finished.resolve();
      }
    } as typeof graffiti.discover;
    relay.subscribe(["root"], receive);
    await relay.close();
    pending.resolve();
    await finished.promise;
    expect(receive).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });
});
