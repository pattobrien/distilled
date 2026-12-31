/**
 * The client side of ACP v2, with what is not yet stable -- hand-written: `connect` for the
 * operations generated in src/unstable-services/v2-client.ts.
 */

import type * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import { connectSide } from "../../connection.ts";
import type { AcpConnectionError } from "../../errors.ts";
import { AcpConnection } from "../../protocol.ts";
import { ASKS, EVENTS, type Handlers } from "../../unstable-services/v2-client.ts";

export interface ConnectOptions<R> extends Handlers<R> {
  /** The open connection to the agent. */
  readonly socket: Socket.Socket;
}

/**
 * A connection to the agent on `socket`. It opens when the layer is built and
 * closes with the layer's scope. The `on*` handlers answer what the agent
 * asks; an ask with no handler is answered "method not found".
 */
export const connect = <R = never>({
  socket,
  ...handlers
}: ConnectOptions<R>): Layer.Layer<AcpConnection, AcpConnectionError, Exclude<R, AcpConnection>> =>
  connectSide(
    { connection: AcpConnection, peer: "agent", events: EVENTS(), asks: ASKS() },
    socket,
    handlers,
  );

export * from "../../errors.ts";
export { AcpConnection, AcpV2UnstableProtocol, type AcpV2UnstableOpError } from "../../protocol.ts";
export type { OpenTag } from "../../traits.ts";
export * from "../../unstable-services/v2-client.ts";
