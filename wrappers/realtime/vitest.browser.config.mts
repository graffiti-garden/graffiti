import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

import { testRelay } from "./test/relay.mts";

export default defineConfig({
  plugins: [testRelay()],
  // Use one copy of the API (including error classes), and PouchDB's browser build.
  resolve: { alias: {
    "pouchdb": fileURLToPath(new URL("../../node_modules/pouchdb/dist/pouchdb.js", import.meta.url)),
    "@graffiti-garden/implementation-local": fileURLToPath(new URL("../../implementations/local/src/index.ts", import.meta.url)),
  } },
  test: {
    include: ["test/**/*.spec.ts"],
    testTimeout: 45_000,
    browser: {
      enabled: true,
      headless: true,
      screenshotFailures: false,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
    },
  },
});
