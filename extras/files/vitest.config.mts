import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Use PouchDB's standalone browser build with its Node shims.
  resolve: { alias: { pouchdb: "pouchdb/dist/pouchdb.js" } },
  test: {
    restoreMocks: true,
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
