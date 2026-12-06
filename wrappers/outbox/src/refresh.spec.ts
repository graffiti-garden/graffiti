import type { GraffitiObjectBase } from "@graffiti-garden/api";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { polyfillNode } from "esbuild-plugin-polyfill-node";
import { chromium } from "playwright";
import { expect, test } from "vitest";

test("flush warns before leaving, and Cache Storage recovers posts and deletes during grace", async () => {
  const script = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      contents: `
      import { GraffitiLocal } from "@graffiti-garden/implementation-local";
      import { GraffitiOutbox } from "./src/index";
      window.session = { actor: "did:local:reload-test" };
      window.uploadBlocked = Promise.resolve();
      window.local = new GraffitiLocal({ continueBuffer: 0 });
      window.graffiti = new GraffitiOutbox({
        graffiti: local, gracePeriod: 60000,
        preparePost: async (...args) => {
          const { object } = await local.preparePost(...args);
          return { object: { ...object, allowed: undefined }, bytes: Uint8Array.of(1, 2, 3) };
        },
        postPrepared: async (prepared, session) => {
          await window.uploadBlocked;
          window.preparedBytes = prepared.bytes instanceof Uint8Array && Array.from(prepared.bytes);
          await local.postPrepared(prepared, session);
        },
      });
      // Playwright serializes the result of evaluate. Read the Blob in the page.
      window.readObject = async object => ({
        ...object, value: { bytes: Array.from(new Uint8Array(await object.value.bytes.arrayBuffer())) },
      });
    `,
    },
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    plugins: [polyfillNode()],
  });
  const server = createServer((request, response) => {
    const module = request.url === "/test.js";
    response.setHeader(
      "Content-Type",
      module ? "text/javascript" : "text/html",
    );
    response.end(
      module
        ? script.outputFiles[0].text
        : '<button>Activate page</button><script type="module" src="/test.js"></script>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch();
    const context = await browser.newContext();
    const page = await context.newPage();
    const warns = () => page.evaluate(() => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test server address");
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.waitForFunction("window.graffiti");
    await page.getByRole("button").click(); // Browsers require user interaction.
    const object = await page.evaluate<GraffitiObjectBase>(
      `graffiti.post({ value: { bytes: new Blob([Uint8Array.of(0, 255)]) }, channels: ['game'] }, session).then(readObject)`,
    );
    expect(object.value).toEqual({ bytes: [0, 255] });
    expect(
      await page.evaluate(
        `local.get(${JSON.stringify(object)}, {}).then(() => false, () => true)`,
      ),
    ).toBe(true);
    expect(await warns()).toBe(false);
    await page.evaluate(`
      window.uploadBlocked = new Promise(() => {});
      void graffiti.flush(${JSON.stringify(object.url)}, session);
    `);
    const [dialog] = await Promise.all([
      page.waitForEvent("dialog"),
      page.close({ runBeforeUnload: true }),
    ]);
    expect(dialog.type()).toBe("beforeunload");
    await dialog.dismiss();
    expect(page.isClosed()).toBe(false);

    let warnings = 0;
    page.on("dialog", async (dialog) => {
      warnings++;
      await dialog.accept();
    });
    await page.reload();
    expect(warnings).toBe(1);
    await page.waitForFunction("window.graffiti");
    expect(
      await page.evaluate(
        `graffiti.get(${JSON.stringify(object)}, {}, session).then(readObject)`,
      ),
    ).toEqual(object);
    expect(await warns()).toBe(false);
    await page.evaluate(
      `graffiti.flush(${JSON.stringify(object.url)}, session)`,
    );
    expect(
      await page.evaluate(`local.get(${JSON.stringify(object)}, {}, session).then(readObject)`),
    ).toEqual(object);
    expect(await page.evaluate("window.preparedBytes")).toEqual([1, 2, 3]);
    await page.evaluate(`graffiti.delete(${JSON.stringify(object.url)}, session)`);
    expect(await warns()).toBe(false);
    await page.reload();
    await page.waitForFunction("window.graffiti");
    expect(
      await page.evaluate(`local.get(${JSON.stringify(object)}, {}, session).then(readObject)`),
    ).toEqual(object);
    expect(await page.evaluate(`
      graffiti.get(${JSON.stringify(object)}, {}, session)
        .then(() => false, error => error.name === "GraffitiErrorNotFound")
    `)).toBe(true);
    await page.evaluate(`graffiti.flush(${JSON.stringify(object.url)}, session)`);
    expect(await page.evaluate(`
      local.get(${JSON.stringify(object)}, {})
        .then(() => false, error => error.name === "GraffitiErrorNotFound")
    `)).toBe(true);
    expect(
      await page.evaluate(
        "caches.open('graffiti-outbox-v1:writes').then(c => c.keys()).then(keys => keys.length)",
      ),
    ).toBe(0);
    await page.getByRole("button").click();
    const closed = page.waitForEvent("close");
    await page.close({ runBeforeUnload: true });
    await closed;
    expect(warnings).toBe(1); // No warning after the final write is confirmed.
  } finally {
    await browser?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}, 30000);
