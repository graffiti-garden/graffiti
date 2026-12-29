import {
  GraffitiBytesJSONSchema,
  type Graffiti,
  type GraffitiPostMedia,
  type GraffitiPostObject,
  type GraffitiSession,
} from "@graffiti-garden/api";
import { expect, it, vi } from "vitest";
import type { GraffitiRpcClient } from "../client/index.js";
import { serveGraffiti } from "../host/index.js";

it("forwards object and media Blobs across three iframe boundaries without reading their bytes", async () => {
  const session = { actor: "did:example:owner", signature: "example-signature" };
  const schema = {
    properties: {
      value: { properties: { data: GraffitiBytesJSONSchema }, required: ["data"] },
    },
  } as const;
  const post = vi.fn(async (object: GraffitiPostObject<typeof schema>, { actor }: GraffitiSession) =>
    ({ ...object, url: "graffiti:test", actor }));
  const flush = vi.fn();
  const postMedia = vi.fn(async (_media: GraffitiPostMedia) => "graffiti:media");
  const root = serveGraffiti({
    sessionEvents: new EventTarget(), post, flush, postMedia,
  } as unknown as Graffiti);
  type RelayWindow = Window & typeof globalThis & {
    client: GraffitiRpcClient;
    host: typeof root;
  };
  const frames: HTMLIFrameElement[] = [];
  const reads = [vi.spyOn(Blob.prototype, "arrayBuffer")];
  let container: Window = window;
  let host = root;
  try {
    for (let depth = 0; depth < 3; depth++) {
      const frame = container.document.createElement("iframe");
      const script = new URL("./blob-frame.ts", import.meta.url);
      frame.srcdoc = `<script type="module" src="${script.href}"></script>`;
      const loaded = new Promise<void>(resolve => frame.onload = () => resolve());
      container.document.body.append(frame);
      frames.push(frame);
      const child = frame.contentWindow as RelayWindow;
      host.connect({ remoteWindow: child });
      await loaded;
      reads.push(vi.spyOn(child.Blob.prototype, "arrayBuffer"));
      host = child.host;
      container = child;
    }

    const leaf = container as RelayWindow;
    const data = new File([new Uint8Array(4 * 1024 * 1024).fill(42)], "private.bin", {
      type: "application/octet-stream",
    });
    const value: { data: Blob } = { data };
    const posting = leaf.client.post<typeof schema>({ value, channels: [] }, session);
    value.data = new Blob();
    const object = await posting;
    expect(object.value.data.size).toBe(data.size);
    expect(object.value.data.type).toBe("");
    const stored = post.mock.calls[0][0].value.data;
    expect(stored).toBeInstanceOf(Blob);
    expect(stored).not.toBeInstanceOf(File);
    expect(stored.size).toBe(data.size);
    expect(post.mock.calls[0][1]).toEqual(session);

    await leaf.client.flush(object, session);
    expect(flush).toHaveBeenCalledWith(object.url, session);

    await expect(leaf.client.postMedia({ data }, session)).resolves.toBe("graffiti:media");
    const upload = postMedia.mock.calls[0][0].data;
    expect(upload).not.toBeInstanceOf(File);
    expect(upload.size).toBe(data.size);
    expect(upload.type).toBe(data.type);
    for (const read of reads) expect(read).not.toHaveBeenCalled();

    const sample = await object.value.data.slice(-1).arrayBuffer();
    expect(new Uint8Array(sample)).toEqual(Uint8Array.of(42));
  } finally {
    for (const read of reads) read.mockRestore();
    for (const frame of frames.reverse()) {
      const child = frame.contentWindow as RelayWindow;
      await child.host?.destroy();
      child.client?.destroy();
      frame.remove();
    }
    await root.destroy();
  }
}, 15_000);
