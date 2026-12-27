import type { GraffitiObject } from "@graffiti-garden/api";
import { type fileSchema, mimeType } from "./file-schema.js";

// Node callers can use the file helpers without including DOM types.
type BrowserHTMLElement = typeof globalThis extends { HTMLElement: { prototype: infer T } }
  ? T
  : never;

type FileObject = GraffitiObject<ReturnType<typeof fileSchema>>;

declare global {
  interface HTMLElementTagNameMap {
    "graffiti-file": BrowserHTMLElement & { object: FileObject | null | undefined };
  }
}

// Only set URLs on elements intended to display or download files. In particular,
// an HTML file mustn't run scripts with the permissions of the embedding page.
function fileAttribute(child: Element, requested: string | null, type: string) {
  if (child instanceof HTMLVideoElement && requested === "poster") return "poster";

  let target: string;
  if (child instanceof HTMLImageElement || child instanceof HTMLMediaElement) {
    target = "src";
  } else if (child instanceof HTMLIFrameElement) {
    const sandbox = child.getAttribute("sandbox")?.toLowerCase().split(/\s+/);
    if (!sandbox || (sandbox.includes("allow-scripts") && sandbox.includes("allow-same-origin"))) return;
    target = "src";
  } else if (child instanceof HTMLAnchorElement && child.hasAttribute("download")) {
    target = "href";
  } else if (child instanceof HTMLObjectElement && type === "application/pdf" && child.type === type) {
    target = "data";
  } else return;

  if (requested === null || requested === target) return target;
}

/** Give the children one browser URL for this file. Return a function to release it. */
function displayFile(host: HTMLElement, { file, type }: FileObject["value"]) {
  // Graffiti stores only the bytes of a Blob. Restore its MIME type for the browser.
  const blob = file.slice(0, file.size, type);
  const url = URL.createObjectURL(blob);
  const mime = mimeType(blob.type);
  let targets = new Map<Element, string>();

  function remove(child: Element, attribute: string) {
    if (child.getAttribute(attribute) !== url) return;
    child.removeAttribute(attribute);
    // Removing src alone can leave the previous recording playing.
    if (attribute === "src" && child instanceof HTMLMediaElement) child.load();
  }

  function update(changes: MutationRecord[] = []) {
    const next = new Map<Element, string>();
    const attribute = host.getAttribute("attribute");

    function collect(parent: Element) {
      for (const child of parent.children) {
        // Nested files can supply different attributes of the same element,
        // e.g. the src and poster of a video. Each file owns only its attribute.
        if (child.localName === "graffiti-file") {
          collect(child);
          continue;
        }
        const target = fileAttribute(child, attribute, mime);
        if (target) next.set(child, target);
      }
    }
    collect(host);

    // Adding a download link or changing a poster mustn't restart the video.
    for (const [child, target] of targets) {
      if (next.get(child) !== target) remove(child, target);
    }
    for (const [child, target] of next) {
      // An iframe applies new sandbox permissions only when it navigates.
      const reload = child instanceof HTMLIFrameElement &&
        changes.some(change => change.target === child && change.attributeName === "sandbox");
      if (targets.get(child) !== target || reload) child.setAttribute(target, url);
    }
    targets = next;
  }

  // Children can arrive after the file or be replaced without changing it.
  const observer = new MutationObserver(update);
  observer.observe(host, {
    childList: true, subtree: true, attributeFilter: ["attribute", "sandbox", "download", "type"],
  });
  update();
  return () => {
    observer.disconnect();
    for (const [child, target] of targets) remove(child, target);
    URL.revokeObjectURL(url);
  };
}

/**
 * Register <graffiti-file> to display an object matching fileSchema().
 * Set its object property to null or undefined to clear the file.
 */
export function defineGraffitiFile() {
  if (customElements.get("graffiti-file")) return;

  class GraffitiFileElement extends HTMLElement {
    #object?: FileObject | null;
    #release?: () => void;

    get object() { return this.#object; }
    set object(object: FileObject | null | undefined) {
      if (object === this.#object) return;
      this.#object = object;
      if (this.isConnected) this.#render();
    }

    connectedCallback() {
      // An object assigned before registration hides the setter above.
      if (Object.hasOwn(this, "object")) {
        this.#object = this.object;
        Reflect.deleteProperty(this, "object");
      }
      this.#render();
    }

    disconnectedCallback() {
      this.#release?.();
      this.#release = undefined;
    }

    #render() {
      this.#release?.();
      this.#release = this.#object ? displayFile(this, this.#object.value) : undefined;
    }
  }

  customElements.define("graffiti-file", GraffitiFileElement);
}
