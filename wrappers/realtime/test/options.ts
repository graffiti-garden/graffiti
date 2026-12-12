import type { GraffitiRealtimeOptions } from "../src/index.js";

// Real Nostr and WebRTC, with signaling confined to the test server.
export const testServers: GraffitiRealtimeOptions = {
  relayUrls: [`ws://${location.host}/test-relay`],
  iceServers: [],
};
