// Historical example, not a fallback: Graffiti signaling requires a session
// to publish discovery records, so it cannot serve anonymous participants.
import type {
  Graffiti,
  GraffitiObjectBase,
  GraffitiObjectStream,
  GraffitiSession,
  JSONSchema,
} from "@graffiti-garden/api";
import {
  createTopicStrategy,
  type BaseRoomConfig,
  type StrategyMessage,
} from "@trystero-p2p/core";

export const PROTOCOL = "graffiti-realtime/v1";
const SIGNAL_TTL = 120_000;
const MAX_POLL_INTERVAL = 4000;
function signalSchema() {
  const minimum = Date.now() - SIGNAL_TTL;
  return {
    properties: {
      value: {
        properties: {
          protocol: { const: PROTOCOL },
          payload: { type: ["string", "object"] },
          expires: {
            type: ["string", "number"],
            format: "date-time",
            minimum,
            formatMinimum: new Date(minimum).toISOString(),
          },
        },
        required: ["protocol", "payload", "expires"],
      },
    },
  } as const satisfies JSONSchema;
}
type SignalSchema = ReturnType<typeof signalSchema>;

/** @internal Graffiti records and cursor polling for Trystero's two topics. */
export class GraffitiRelay {
  private closed = false;
  private records = new Map<
    string,
    ReturnType<typeof setTimeout> | undefined
  >();
  private subscriptions = new Map<() => void, () => void>();

  constructor(
    private graffiti: Graffiti,
    private session: GraffitiSession,
    private report: (error: unknown) => void,
  ) {}

  async post(
    value: GraffitiObjectBase["value"],
    channels: string[],
    ttl?: number,
  ) {
    if (this.closed) throw new Error("The realtime room has been left.");
    const object = await this.graffiti.post({ value, channels }, this.session);
    this.records.set(
      object.url,
      ttl ? setTimeout(() => void this.remove(object.url), ttl) : undefined,
    );
    try {
      // Graffiti requests are not abortable; a write can finish after leave.
      if (this.closed) throw new Error("The realtime room has been left.");
      await this.graffiti.flush(object.url, this.session);
      if (this.closed) throw new Error("The realtime room has been left.");
      return object;
    } catch (error) {
      // Failed attempts must not leave identity records behind when retried.
      await this.remove(object.url);
      throw error;
    }
  }

  async publish(topic: string, message: StrategyMessage) {
    this.wake();
    try {
      // Topic strategies exchange JSON; Graffiti performs serialization.
      await this.post(
        {
          protocol: PROTOCOL,
          payload: message,
          expires: Date.now() + SIGNAL_TTL,
        },
        [`realtime:${topic}`],
        SIGNAL_TTL,
      );
    } catch (error) {
      if (!this.closed) this.report(error);
      throw error;
    }
  }

  /** Connection activity resumes fast polling without starting a second poll. */
  wake() {
    for (const wake of this.subscriptions.values()) wake();
  }

  subscribe(
    topics: string[],
    receive: (topic: string, message: StrategyMessage) => unknown,
  ) {
    if (this.closed) return () => {};
    let stopped = false;
    let cursor: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let iterator: GraffitiObjectStream<SignalSchema> | undefined;
    let polling = false;
    let interval = 0;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      this.subscriptions.delete(stop);
      void iterator?.return({ cursor: "" }).catch(this.report);
    };
    const poll = async () => {
      polling = true;
      const started = Date.now();
      interval = Math.min(interval * 2 || 1000, MAX_POLL_INTERVAL);
      try {
        // Signals are public (SDP is encrypted by Trystero). Reading them needs
        // no session or personal-inbox query; publishing still authenticates.
        iterator =
          cursor !== undefined
            ? this.graffiti.continueDiscover<SignalSchema>(cursor)
            : this.graffiti.discover<SignalSchema>(
                topics.map(topic => `realtime:${topic}`),
                signalSchema(),
              );
        while (!stopped) {
          const next = await iterator.next();
          if (stopped) return;
          if (next.done) {
            cursor = next.value.cursor;
            break;
          }
          if (next.value.error) {
            interval = MAX_POLL_INTERVAL;
            this.report(next.value.error);
            continue;
          }
          if (next.value.tombstone) continue;
          const value = next.value.object.value;
          if (new Date(value.expires).getTime() <= Date.now()) continue;
          interval = 0;
          // Finish processing an SDP message before delivering the next signal.
          // Trystero's async decryption can otherwise let a candidate overtake it.
          for (const topic of topics) {
            if (!next.value.object.channels.includes(`realtime:${topic}`)) continue;
            await Promise.resolve()
              .then(() => {
                if (!stopped) return receive(topic, value.payload);
              })
              .catch(this.report);
          }
        }
      } catch (error) {
        if (stopped) return;
        cursor = undefined;
        if (
          error instanceof Error &&
          error.name === "GraffitiErrorCursorExpired"
        ) {
          interval = 0;
        } else {
          interval = MAX_POLL_INTERVAL;
          this.report(error);
        }
      } finally {
        polling = false;
        // Count time already spent in the underlying call, including its backoff.
        if (!stopped) timer = setTimeout(() => void poll(), Math.max(0, interval - (Date.now() - started)));
      }
    };
    this.subscriptions.set(stop, () => {
      interval = 0;
      if (!polling && !stopped) { clearTimeout(timer); void poll(); }
    });
    void poll();
    return stop;
  }

  private async remove(url: string) {
    clearTimeout(this.records.get(url));
    if (!this.records.delete(url)) return;
    try {
      await this.graffiti.delete(url, this.session);
      await this.graffiti.flush(url, this.session);
    } catch (error) {
      // A failed explicit flush may already have discarded its pending post.
      if (!(error instanceof Error) || error.name !== "GraffitiErrorNotFound")
        this.report(error);
    }
  }

  async close() {
    this.closed = true;
    for (const stop of this.subscriptions.keys()) stop();
    await Promise.all([...this.records.keys()].map((url) => this.remove(url)));
  }
}

interface Config extends BaseRoomConfig {
  relay: GraffitiRelay;
}
export function joinTransport(config: Config, channel: string) {
  // Each room instance gets a fresh endpoint and signaling inbox.
  return createTopicStrategy<GraffitiRelay, Config>({
    init: ({ relay }) => relay,
    // Trystero registers self, then root. Graffiti can read both addresses in
    // one query, so start a single subscription when root is registered.
    subscribeTopic: (relay, _topic, receive, context) => context.kind === "root"
      ? relay.subscribe([context.rootTopic, context.selfTopic], receive)
      : () => {},
    publishTopic: (relay, topic, message) => relay.publish(topic, message),
  })(config, channel);
}
