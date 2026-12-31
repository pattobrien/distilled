/**
 * The client side of ACP v2, with what is not yet stable -- hand-written: `connect` for the
 * operations generated in src/unstable-services/v2-client.ts.
 */

import type * as Layer from "effect/Layer";
import {
  connectSide,
  type ExtensionHandlers,
  type OpenOptions,
  type Side,
} from "../../connection.ts";
import type { AcpConnectionError } from "../../errors.ts";
import { type Agreed, type Version, versionOf } from "../../negotiate.ts";
import { AcpConnection } from "../../protocol.ts";
import {
  ASKS,
  EVENTS,
  type EventHandlers,
  type Handlers,
  initialize,
  type InitializeError,
  type InitializeRequest,
  type InitializeResponse,
} from "../../unstable-services/v2-client.ts";

const side = (): Side<AcpConnection> => ({
  connection: AcpConnection,
  peer: "agent",
  events: EVENTS(),
  asks: ASKS(),
});

export interface ConnectOptions<R>
  extends OpenOptions, Handlers<R>, EventHandlers<R>, ExtensionHandlers<R> {}

/**
 * A connection to the agent on `socket`. It opens when the layer is built and
 * closes with the layer's scope. The `on*` handlers answer what the agent
 * asks; an ask with no handler is answered "method not found". A handler of an
 * event, such as `onSessionUpdate`, takes the place of its stream: it runs for
 * one event at a time, in the order they arrived. A handler can call this module's
 * operations, for example `cancelSession`.
 */
export const connect = <R = never>({
  socket,
  onProblem,
  eventBuffer,
  maxMessageBytes,
  ...handlers
}: ConnectOptions<R>): Layer.Layer<AcpConnection, AcpConnectionError, Exclude<R, AcpConnection>> =>
  connectSide(side(), { socket, onProblem, eventBuffer, maxMessageBytes }, handlers);

export interface VersionOptions<R> extends Handlers<R>, EventHandlers<R>, ExtensionHandlers<R> {
  /** What `initialize` tells the agent, without the version. */
  readonly initialize: Omit<InitializeRequest, "protocolVersion">;
}

/** This version for `negotiate`, with the handlers `connect` takes. */
export const version = <R = never>({
  initialize: params,
  ...handlers
}: VersionOptions<R>): Version<
  Agreed<2, InitializeResponse>,
  InitializeError,
  Exclude<NoInfer<R>, AcpConnection>
> => versionOf(2, side(), initialize({ ...params, protocolVersion: 2 }), handlers);

export type { ExtensionHandlers, ExtensionMessage } from "../../connection.ts";
export * from "../../errors.ts";
export {
  closed,
  drained,
  AcpConnection,
  AcpV2UnstableProtocol,
  type AcpV2UnstableOpError,
} from "../../protocol.ts";
export type { OpenTag } from "../../traits.ts";
export * from "../../unstable-services/v2-client.ts";
