import * as Net from "node:net";
import type { ConfigError } from "@distilled.cloud/core/config";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";
import * as Connection from "./connection.ts";

export type { SocketConfig } from "./connection.ts";

const ORIGIN = "http://localhost";

export const layerWebSocketConstructor = (
  socketPath: string,
): Layer.Layer<Socket.WebSocketConstructor, ConfigError> =>
  Layer.effect(
    Socket.WebSocketConstructor,
    Effect.map(Connection.check({ socketPath }), (checked) => (url, options) => {
      const createConnection = () => Net.connect({ path: checked.socketPath });
      return options === undefined || typeof options === "string" || Array.isArray(options)
        ? new NodeWS.WebSocket(url, options, { createConnection })
        : new NodeWS.WebSocket(url, options.protocols, {
            headers: options.headers,
            createConnection,
          });
    }),
  );

export const layer = (
  config: Connection.SocketConfig,
): Layer.Layer<Connection.RexConnection, Connection.ConnectError> => {
  const { socketPath, ...options } = config;
  return Layer.provide(
    Connection.layer({ ...options, url: ORIGIN }),
    layerWebSocketConstructor(socketPath),
  );
};
