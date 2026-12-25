import { Duration } from "@moq/clock";
import { Path } from "@moq/net";
import { Effect, type Getter } from "@moq/signals";

export const ms = Duration.millis;
export const name = Path.from("stream.hang");
export const lifetimeMs = 3000;

// The publisher also decodes a probe to measure audio delay. See test/performance/COMPATIBILITY.md.
export function requireAudio() {
  if (!(globalThis.AudioEncoder && globalThis.AudioDecoder && globalThis.AudioData && globalThis.EncodedAudioChunk)) {
    throw new Error("Audio streaming requires native audio WebCodecs");
  }
}

// Scope MoQ resources, pending reads and timers to the same lifetime.
export class Lifetime extends Effect {
  error?: unknown;

  use<T extends { close(): void }>(resource: T): T {
    this.cleanup(() => resource.close());
    return resource;
  }

  fail = (error: unknown) => {
    if (error == null || this.error != null) return;
    this.error = error;
    this.close();
  };

  wait<T>(pending: Promise<T>): Promise<T | undefined> {
    return this.race([pending]);
  }

  async ready<T>(signal: Getter<T | undefined>) {
    while (!this.abort.aborted && signal.peek() === undefined) await this.wait(signal.changed());
    return signal.peek();
  }
}
