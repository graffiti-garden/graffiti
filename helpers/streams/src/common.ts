import { Path } from "@moq/net";
import { Effect, type Getter } from "@moq/signals";

// Each player/publisher has its own in-memory MoQ origin. This is not a server URL.
export const broadcastName = Path.from("stream.hang");
// The demo configures a one-second grace period for these short-lived objects.
// Decoder buffering and presence detection have separate, longer lifetimes.
export const objectLifetimeMs = 250;
export const announceIntervalMs = 500;
export const presenceMs = 3000;
export const bufferMs = 3000;
export const maxObjectSize = 3 * 1024 * 1024;

/** Close MoQ components before their dependencies, even if setup only got partway. */
export class Resources {
  private readonly stack: { close(): void }[] = [];
  use<T extends { close(): void }>(resource: T) {
    this.stack.push(resource);
    return resource;
  }
  close() {
    while (this.stack.length) this.stack.pop()!.close();
  }
}

/** Closing interrupts waits. In-flight Graffiti writes must still settle. */
export function start(task: (lifetime: Effect) => Promise<void>) {
  const lifetime = new Effect();
  const done = task(lifetime).finally(() => lifetime.close());
  void done.catch(() => {});
  return { done, stop() { lifetime.close(); return done; } };
}

export async function defined<T>(value: Getter<T | undefined>, lifetime: Effect) {
  while (value.peek() === undefined && !lifetime.abort.aborted) await lifetime.race(value.changed());
  return value.peek();
}

export async function pause(ms: number, lifetime: Effect) {
  const delay = Promise.withResolvers<void>();
  const timer = setTimeout(delay.resolve, ms);
  await lifetime.race(delay.promise);
  clearTimeout(timer);
}
