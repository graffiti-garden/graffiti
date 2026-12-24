import type { Graffiti, GraffitiSession } from "@graffiti-garden/api";
import { mimeType, type GraffitiFileAccept } from "./accept.js";
import { getFile, type GraffitiFile } from "./files.js";

declare global {
  interface HTMLElementTagNameMap {
    "graffiti-file": HTMLElement & {
      url: string;
      get accept(): GraffitiFileAccept;
      set accept(value: GraffitiFileAccept | string);
      session?: GraffitiSession | null;
      maxSize?: number;
      refresh: boolean;
    };
  }
}

const readAttributes = ["url", "accept", "max-size", "refresh"];

function setAttribute(element: Element, name: string, value?: string | null) {
  if (value == null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

function forwardAttributes(host: HTMLElement, child: HTMLElement) {
  // Removing an override restores the native element's initial value.
  const defaults = new Map(Array.from(child.attributes, attr => [attr.name, attr.value]));
  function forward(name: string) {
    if (readAttributes.includes(name)) return;
    const value = host.getAttribute(name) ?? defaults.get(name);
    setAttribute(child, name, value);
    // The muted attribute alone only sets the initial playback state.
    if (name === "muted" && child instanceof HTMLMediaElement) child.muted = value != null;
  }

  host.getAttributeNames().forEach(forward);
  const observer = new MutationObserver(changes => {
    for (const { attributeName } of changes) {
      if (attributeName) forward(attributeName);
    }
  });
  observer.observe(host, { attributes: true });
  return observer;
}

function render({ file, actor }: GraffitiFile, url: string) {
  const type = mimeType(file.type);
  const [kind] = type.split("/");
  if (kind === "image") {
    const image = document.createElement("img");
    image.alt = `An image by ${actor}`;
    image.src = url;
    return image;
  }
  if (kind === "audio" || kind === "video") {
    const player = document.createElement(kind);
    player.controls = true;
    player.src = url;
    return player;
  }
  if (type === "text/html") {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "");
    frame.src = url;
    return frame;
  }
  if (type === "application/pdf") {
    const pdf = document.createElement("object");
    pdf.type = type;
    pdf.data = url;
    return pdf;
  }
  const link = document.createElement("a");
  link.textContent = "Download file";
  link.download = "";
  link.href = url;
  return link;
}

/** Register <graffiti-file> once per page. */
export function defineGraffitiFile(graffiti: Graffiti) {
  class GraffitiFileElement extends HTMLElement {
    static observedAttributes = readAttributes;
    #session?: GraffitiSession | null;
    #release?: () => void;
    #version = 0;

    get url() { return this.getAttribute("url") ?? ""; }
    set url(url: string) { this.setAttribute("url", url); }

    get maxSize() {
      const limit = this.getAttribute("max-size");
      return limit === null ? undefined : Number(limit);
    }
    set maxSize(value: number | undefined) {
      setAttribute(this, "max-size", value?.toString());
    }

    get refresh() { return this.hasAttribute("refresh"); }
    set refresh(refresh: boolean) { this.toggleAttribute("refresh", refresh); }

    // Sessions stay in JavaScript, never in the DOM.
    get session() { return this.#session; }
    set session(session: GraffitiSession | null | undefined) {
      if (session === this.#session) return;
      this.#session = session;
      if (this.isConnected) this.#update();
    }

    get accept(): GraffitiFileAccept {
      return { types: this.getAttribute("accept")?.split(",").map(type => type.trim()) };
    }
    set accept(accept: GraffitiFileAccept | string) {
      if (typeof accept === "string") {
        this.setAttribute("accept", accept);
        return;
      }
      // MIME parameters don't participate in matching and may contain commas.
      setAttribute(this, "accept", accept?.types?.map(mimeType).join(","));
    }

    connectedCallback() { this.#update(); }
    disconnectedCallback() { this.#update(); }

    attributeChangedCallback(_name: string, previous: string | null, value: string | null) {
      if (this.isConnected && previous !== value) this.#update();
    }

    async #update() {
      // Immediately clear the previous file, including when the session changes.
      const version = ++this.#version;
      this.#release?.();
      this.#release = undefined;
      const url = this.isConnected && this.url;
      this.textContent = url ? "Loading…" : "";
      if (!url) return;

      // Group changes made together, and ignore superseded reads.
      await Promise.resolve();
      if (version !== this.#version) return;
      try {
        const result = await getFile(graffiti, url, this.accept, {
          session: this.session,
          refresh: this.refresh,
          maxSize: this.maxSize,
        });
        if (version !== this.#version) return;
        const objectUrl = URL.createObjectURL(result.file);
        const child = render(result, objectUrl);
        const observer = forwardAttributes(this, child);
        this.#release = () => {
          observer.disconnect();
          URL.revokeObjectURL(objectUrl);
        };
        this.replaceChildren(child);
      } catch (error) {
        if (version !== this.#version) return;
        this.textContent = "Could not load file";
        this.dispatchEvent(new CustomEvent("error", { detail: error }));
      }
    }
  }

  customElements.define("graffiti-file", GraffitiFileElement);
}
