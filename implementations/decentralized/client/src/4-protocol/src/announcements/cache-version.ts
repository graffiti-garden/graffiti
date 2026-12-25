// Discovery cursors depend on these stores. Bump them together when their format changes.
export const DISCOVERY_CACHE_VERSION = 35;

export const discoveryCacheName = (store: string) =>
  `graffiti-discovery-v${DISCOVERY_CACHE_VERSION}-${store}`;
