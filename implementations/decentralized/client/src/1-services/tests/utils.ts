import type { GraffitiObjectBase } from "@graffiti-garden/api";

export function randomIndex(): GraffitiObjectBase {
  return {
    url: `graffiti:${crypto.randomUUID()}`,
    actor: "did:example:author",
    channels: [crypto.randomUUID()],
    value: { example: true },
  };
}

export async function readMessages<T>(stream: AsyncGenerator<T, { cursor: string }>) {
  const messages: T[] = [];
  while (true) {
    const next = await stream.next();
    if (next.done) return { messages, cursor: next.value.cursor };
    messages.push(next.value);
  }
}
