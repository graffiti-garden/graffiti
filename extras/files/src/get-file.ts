import type { Graffiti, GraffitiSession } from "@graffiti-garden/api";
import { mimeType, type GraffitiFileAccept } from "./accept.js";
import { getFile, type GraffitiFile } from "./files.js";

declare global {
  interface HTMLElementTagNameMap {
    "graffiti-get-file": HTMLElement & {
      url: string;
      get accept(): GraffitiFileAccept;
      set accept(value: GraffitiFileAccept | string);
      session?: GraffitiSession | null;
      refresh: boolean;
    };
  }
}

// Only forward presentation attributes. The file determines the source, and
// the caller can't remove the sandbox on HTML documents.
const presentation = [
  "alt", "width", "height", "loading", "decoding", "title", "lang",
  "aria-label", "aria-labelledby", "aria-describedby", "download",
  "autoplay", "loop", "muted", "playsinline", "preload", "poster",
];

function setAttribute(element: Element, name: string, value?: string | null) {
  if (value == null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

function forward(child: Element, name: string, value: string | null) {
  // Muting a playing video requires updating the property too.
  if (name === "muted" && child instanceof HTMLMediaElement) child.muted = value !== null;
  if (name === "download" && child instanceof HTMLAnchorElement) child.download = value ?? "";
  else setAttribute(child, name, value);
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

/** Register <graffiti-get-file> once per page. */
export function defineGraffitiGetFile(graffiti: Graffiti) {
  class GraffitiGetFile extends HTMLElement {
    static observedAttributes = ["url", "accept", "max-bytes", "refresh", ...presentation];
    #session?: GraffitiSession | null;
    #objectUrl?: string;
    #version = 0;

    get url() { return this.getAttribute("url") ?? ""; }
    set url(url: string) { this.setAttribute("url", url); }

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
      const types = this.getAttribute("accept")?.split(",").map(type => type.trim());
      const limit = this.getAttribute("max-bytes");
      return { types, maxBytes: limit === null ? undefined : Number(limit) };
    }
    set accept(accept: GraffitiFileAccept | string) {
      if (typeof accept === "string") {
        this.setAttribute("accept", accept);
        return;
      }
      // MIME parameters don't participate in matching and may contain commas.
      setAttribute(this, "accept", accept?.types?.map(mimeType).join(","));
      setAttribute(this, "max-bytes", accept?.maxBytes?.toString());
    }

    connectedCallback() { this.#update(); }
    disconnectedCallback() { this.#update(); }

    attributeChangedCallback(name: string, previous: string | null, value: string | null) {
      if (!this.isConnected || previous === value) return;
      if (!presentation.includes(name)) this.#update();
      else if (this.firstElementChild) forward(this.firstElementChild, name, value);
    }

    async #update() {
      // Immediately clear the previous file, including when the session changes.
      const version = ++this.#version;
      if (this.#objectUrl) URL.revokeObjectURL(this.#objectUrl);
      this.#objectUrl = undefined;
      const url = this.isConnected && this.url;
      this.textContent = url ? "Loading…" : "";
      if (!url) return;

      // Group changes made together, and ignore superseded reads.
      await Promise.resolve();
      if (version !== this.#version) return;
      try {
        const result = await getFile(graffiti, url, this.accept, {
          session: this.session, refresh: this.refresh,
        });
        if (version !== this.#version) return;
        this.#objectUrl = URL.createObjectURL(result.file);
        const child = render(result, this.#objectUrl);
        for (const name of presentation) {
          if (this.hasAttribute(name)) forward(child, name, this.getAttribute(name));
        }
        this.replaceChildren(child);
      } catch (error) {
        if (version !== this.#version) return;
        this.textContent = "Could not load file";
        this.dispatchEvent(new CustomEvent("error", { detail: error }));
      }
    }
  }

  customElements.define("graffiti-get-file", GraffitiGetFile);
}
