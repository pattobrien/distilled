/**
 * The agent side of ACP v2, with what is not yet stable -- hand-written: `connect` for the
 * operations generated in src/unstable-services/v2-agent.ts.
 */

import type * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import { connectSide } from "../../connection.ts";
import type { AcpConnectionError } from "../../errors.ts";
import { AcpAgentConnection } from "../../protocol.ts";
import { ASKS, EVENTS, type Handlers } from "../../unstable-services/v2-agent.ts";

export interface ConnectOptions<R> extends Handlers<R> {
  /** The open connection to the client. */
  readonly socket: Socket.Socket;
}

/**
 * A connection to the client on `socket`. It opens when the layer is built and
 * closes with the layer's scope. The `on*` handlers answer what the client
 * asks; an ask with no handler is answered "method not found". A handler can
 * call this module's operations, for example `updateSession`.
 */
export const connect = <R = never>({
  socket,
  ...handlers
}: ConnectOptions<R>): Layer.Layer<
  AcpAgentConnection,
  AcpConnectionError,
  Exclude<R, AcpAgentConnection>
> =>
  connectSide(
    { connection: AcpAgentConnection, peer: "client", events: EVENTS(), asks: ASKS() },
    socket,
    handlers,
  );

export * from "../../errors.ts";
export {
  AcpAgentConnection,
  AcpAgentV2UnstableProtocol,
  type AcpV2UnstableOpError,
} from "../../protocol.ts";
export type { OpenTag } from "../../traits.ts";
export * from "../../unstable-services/v2-agent.ts";
