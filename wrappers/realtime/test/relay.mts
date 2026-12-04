import { WebSocketServer, type WebSocket } from "ws";
import type { Plugin } from "vite";

/** A test-only NIP-01 relay: subscriptions, ephemeral events, and acknowledgments. */
export function testRelay(): Plugin {
  return { name: "test-nostr-relay", configureServer(server) {
    if (!server.httpServer) return;
    const relay = new WebSocketServer({ noServer: true });
    const subscribers = new Map<WebSocket, Map<string, { kinds: number[]; "#x": string[] }>>();
    server.httpServer!.on("upgrade", (request, socket, head) => {
      if (request.url !== "/test-relay") return;
      relay.handleUpgrade(request, socket, head, client => relay.emit("connection", client));
    });
    relay.on("connection", socket => {
      const subscriptions = new Map();
      subscribers.set(socket, subscriptions);
      socket.on("close", () => subscribers.delete(socket));
      socket.on("message", data => {
        const [kind, id, value] = JSON.parse(String(data));
        if (kind === "REQ") {
          subscriptions.set(id, value);
          socket.send(JSON.stringify(["EOSE", id]));
        } else if (kind === "CLOSE") subscriptions.delete(id);
        else if (kind === "EVENT") {
          const event = id;
          for (const [client, filters] of subscribers) for (const [subscription, filter] of filters) {
            if (filter.kinds.includes(event.kind) && event.tags.some(([tag, topic]: string[]) => tag === "x" && filter["#x"].includes(topic))) {
              client.send(JSON.stringify(["EVENT", subscription, event]));
            }
          }
          socket.send(JSON.stringify(["OK", event.id, true, ""]));
        }
      });
    });
    server.httpServer!.on("close", () => { for (const client of relay.clients) client.terminate(); relay.close(); });
  } };
}
