import { describe, expect, it } from "vitest";
import { h } from "vue";
import { renderToString } from "vue/server-renderer";
import { mediaLabels } from "../src/ui/media.js";
import ObjectValue from "../src/ui/prompts/ObjectValue.vue";

it("previews the file alongside the other fields in an object", async () => {
  const value = { file: new Blob(["image"]), type: "image/png", caption: "Sunrise" };
  const html = await renderToString(h(ObjectValue, { value }));
  expect(html).toContain("<img");
  expect(html).toContain("image/png");
  expect(html).toContain("Sunrise");
});

describe("mediaLabels", () => {
  it.each([
    "text/html",
    "application/xhtml+xml",
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ])("classifies %s as a document", (type) => {
    expect(mediaLabels(type).item).toBe("document");
  });

  it.each(["text/plain", "application/json", "text/css"])(
    "keeps %s classified as text",
    (type) => {
      expect(mediaLabels(type).item).toBe("text");
    },
  );
});
