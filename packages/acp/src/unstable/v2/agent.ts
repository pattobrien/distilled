/**
 * The agent side of ACP v2, with what is not yet stable -- hand-written: `connect` for the
 * operations generated in src/unstable-services/v2-agent.ts.
 */

import type * as Layer from "effect/Layer";
import { connectSide, type ExtensionHandlers, type OpenOptions } from "../../connection.ts";
import type { AcpConnectionError } from "../../errors.ts";
import { AcpAgentConnection } from "../../protocol.ts";
import {
  ASKS,
  EVENTS,
  type EventHandlers,
  type Handlers,
} from "../../unstable-services/v2-agent.ts";

export interface ConnectOptions<R>
  extends OpenOptions, Handlers<R>, EventHandlers<R>, ExtensionHandlers<R> {}

/**
 * A connection to the client on `socket`. It opens when the layer is built and
 * closes with the layer's scope. The `on*` handlers answer what the client
 * asks; an ask with no handler is answered "method not found". A handler of an
 * event, such as `onSessionCancel`, takes the place of its stream: it runs for
 * one event at a time, in the order they arrived. A handler can call this module's
 * operations, for example `updateSession`.
 */
export const connect = <R = never>({
  socket,
  onProblem,
  eventBuffer,
  maxMessageBytes,
  ...handlers
}: ConnectOptions<R>): Layer.Layer<
  AcpAgentConnection,
  AcpConnectionError,
  Exclude<R, AcpAgentConnection>
> =>
  connectSide(
    { connection: AcpAgentConnection, peer: "client", events: EVENTS(), asks: ASKS() },
    { socket, onProblem, eventBuffer, maxMessageBytes },
    handlers,
  );

export type { ExtensionHandlers, ExtensionMessage } from "../../connection.ts";
export * from "../../errors.ts";
export {
  agentClosed as closed,
  agentDrained as drained,
  AcpAgentConnection,
  AcpAgentV2UnstableProtocol,
  type AcpV2UnstableOpError,
} from "../../protocol.ts";
export type { OpenTag } from "../../traits.ts";
export * from "../../unstable-services/v2-agent.ts";
