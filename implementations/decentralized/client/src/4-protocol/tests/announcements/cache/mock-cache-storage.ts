import { mockCacheStorage as mockStorage } from "../../../../0-shared/tests/mock-cache-storage.js";
import { discoveryCacheName } from "../../../src/announcements/version.js";

export function mockCacheStorage() {
  return mockStorage(discoveryCacheName);
}
