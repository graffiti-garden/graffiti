import type { Graffiti, GraffitiSession } from "@graffiti-garden/api";
import { Path } from "@moq/net";
import type { Getter } from "@moq/signals";

// Each player/publisher has its own in-memory MoQ origin. This is not a server URL.
export const broadcastName = Path.from("stream.hang");
// Graffiti objects are deleted well inside the default one-second outbox grace.
// Decoder buffering and presence detection have separate, longer lifetimes.
export const objectLifetimeMs = 250;
export const announceIntervalMs = 500;
export const presenceMs = 3000;
export const bufferMs = 3000;
export const maxObjectSize = 3 * 1024 * 1024;

/** Stop waiting promptly, removing the listener even when the operation finishes first. */
export function abortable<T>(promise: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function defined<T>(value: Getter<T | undefined>, signal: AbortSignal): Promise<T> {
  while (value.peek() === undefined) await abortable(value.changed(), signal);
  signal.throwIfAborted();
  return value.peek()!;
}

export async function remove(graffiti: Graffiti, url: string, session: GraffitiSession) {
  try {
    await graffiti.delete(url, session);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "GraffitiErrorNotFound") throw error;
  }
}

export async function pause(ms: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve, ms); }), signal); }
  finally { clearTimeout(timer); }
}
