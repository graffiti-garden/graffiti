import { mockCacheStorage as mockStorage } from "../../../../0-shared/tests/mock-cache-storage.js";
import { discoveryCacheName } from "../../../src/announcements/cache-version.js";

export function mockCacheStorage() {
  return mockStorage(discoveryCacheName);
}
