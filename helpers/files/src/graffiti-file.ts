import type { Graffiti, GraffitiSession } from "@graffiti-garden/api";
import { mimeType } from "./accept.js";
import { getFile, type GraffitiFile } from "./files.js";

// Node callers can use the file helpers without including DOM types.
type BrowserHTMLElement = typeof globalThis extends { HTMLElement: { prototype: infer T } }
  ? T
  : never;

declare global {
  interface HTMLElementTagNameMap {
    "graffiti-file": BrowserHTMLElement & {
      url: string;
      get accept(): string[];
      set accept(value: readonly string[] | string | undefined);
      session?: GraffitiSession | null;
      maxSize?: number;
      refresh: boolean;
    };
  }
}

const readAttributes = ["url", "accept", "max-size", "refresh"];
// The file determines the native element's source and MIME type.
const fileAttributes = ["src", "srcset", "srcdoc", "href", "data", "type"];

function setAttribute(element: Element, name: string, value?: string | null) {
  if (value == null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

function forwardAttributes(host: HTMLElement, child: HTMLElement) {
  // Removing an override restores the native element's initial value.
  const defaults = new Map(Array.from(child.attributes, attr => [attr.name, attr.value]));
  function forward(name: string) {
    if (readAttributes.includes(name) || fileAttributes.includes(name)) return;
    // Keep IDs unique and avoid handling a bubbling event twice.
    if (name === "id" || name.startsWith("on")) return;
    const value = host.getAttribute(name) ?? defaults.get(name);

    // An iframe applies new sandbox permissions only when it navigates.
    const reloadFrame = name === "sandbox" && child instanceof HTMLIFrameElement &&
      child.isConnected && child.getAttribute(name) !== value;
    setAttribute(child, name, value);
    if (reloadFrame) child.src = child.src;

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

/** Register <graffiti-file>. Later calls keep the original Graffiti instance. */
export function defineGraffitiFile(graffiti: Graffiti) {
  if (customElements.get("graffiti-file")) return;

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

    get accept(): string[] {
      const accept = this.getAttribute("accept")?.trim();
      return accept ? accept.split(",").map(type => type.trim()) : [];
    }
    set accept(accept: readonly string[] | string | undefined) {
      if (typeof accept === "string") {
        this.setAttribute("accept", accept);
        return;
      }
      // MIME parameters don't participate in matching and may contain commas.
      // An invalid pattern mustn't become an empty attribute, which accepts any file.
      const types = accept?.map(type => mimeType(type) || "invalid");
      setAttribute(this, "accept", types?.join(",") || undefined);
    }

    connectedCallback() {
      // Properties set before registration hide the setters above. Reassign
      // them through the setters so later changes also update the file.
      for (const name of ["url", "accept", "session", "maxSize", "refresh"] as const) {
        if (!Object.hasOwn(this, name)) continue;
        const value = this[name];
        Reflect.deleteProperty(this, name);
        Reflect.set(this, name, value);
      }
      this.#update();
    }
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
