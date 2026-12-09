import type { DecentralizedIdentifiers, StorageBuckets } from "../index.js";
import { DecentralizedIdentifiers as DidResolver, createStorageBucketAdapter } from "../src/index.js";
import { decentralizedTestUsers, useCloudflareTestEnvironment } from "../src/common/custom-cloudflare/tests/environment.js";

export const didFixtures = [{
  name: "did:web and did:plc",
  useAdapter(): DecentralizedIdentifiers {
    useCloudflareTestEnvironment();
    return new DidResolver();
  },
  examples: [
    { method: "did:web", did: "did:web:identity.foundation" },
    { method: "did:plc", did: "did:plc:44ybard66vv44zksje25o7dz" },
  ],
}];

const { bucketEndpoint, token } = decentralizedTestUsers[0];
export const storageBucketFixtures = [{
  name: "custom-cloudflare",
  useAdapter(): StorageBuckets {
    useCloudflareTestEnvironment();
    return createStorageBucketAdapter()(bucketEndpoint);
  },
  bucketEndpoint,
  token,
}];
