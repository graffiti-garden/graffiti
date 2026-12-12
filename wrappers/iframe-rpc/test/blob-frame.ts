import { GraffitiRpcClient } from "../client/index.js";
import { serveGraffiti } from "../host/index.js";

const client = new GraffitiRpcClient({ remoteWindow: parent });
Object.assign(window, { client, host: serveGraffiti(client) });
