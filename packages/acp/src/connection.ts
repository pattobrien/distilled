/**
 * An ACP connection, as a layer -- hand-written. The operations on it are
 * generated from the ACP schemas.
 *
 * The SDK never starts the agent. The caller opens the connection (a TCP or
 * unix socket, a WebSocket, or the stdio of a process it started) and passes
 * it in as an Effect `Socket`. ACP sends one JSON-RPC 2.0 message per line.
 */

import * as Duplex from "@distilled.cloud/core/duplex";
import * as MaxMessageBytes from "@distilled.cloud/core/max-message-bytes";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import { AcpConnectionError, AcpParseError } from "./errors.ts";
import type { AcpV2UnstableOpError, AcpWireError } from "./protocol.ts";

/** One side of a connection: what its generated module says it can get. */
export interface Side<Id> {
  /** The service its operations use. */
  readonly connection: Context.Key<Id, Duplex.Connection<AcpWireError>>;
  readonly peer: "agent" | "client";
  readonly events: ReadonlyArray<Duplex.Event & { readonly key: string }>;
  readonly asks: ReadonlyArray<Duplex.Ask>;
}

export interface OpenOptions {
  /** The open connection to the peer. `Duplex.socketFromStreams` makes one of a process's stdio. */
  readonly socket: Socket.Socket;
  /**
   * Told what no caller can be: a handler that crashed, an event that does not
   * match its schema, a line that is not JSON-RPC. The problem holds what the
   * peer sent. @default logs the problem, without what the peer sent
   */
  readonly onProblem?: (problem: Duplex.Problem<AcpWireError>) => Effect.Effect<void>;
  /**
   * How many events may wait to be read, for each stream and for all `on*`
   * handlers together. One more fails the stream, or ends the connection.
   * @default 1024
   */
  readonly eventBuffer?: number;
  /**
   * The largest message the peer may send, in bytes. A larger one ends the
   * connection. @default the `MaxMessageBytes` layer, else 16 MiB
   */
  readonly maxMessageBytes?: number;
}

/**
 * A message of a method the schema does not have: an extension, whose name
 * starts with `_`, or one of a newer schema.
 */
export interface ExtensionMessage {
  readonly method: string;
  /** As the peer sent them, unchecked and with their secrets; `null` without any. */
  readonly params: unknown;
}

/** To send one, use `request` and `notify` of the connection (`AcpConnection`, `AcpAgentConnection`). */
export interface ExtensionHandlers<R = never> {
  /**
   * Answers a request of a method the schema does not have, with a JSON value.
   * @default it is answered "method not found"
   */
  readonly onExtensionMethod?: (
    input: ExtensionMessage,
  ) => Effect.Effect<unknown, Duplex.AskRefused | AcpV2UnstableOpError, R>;
  /**
   * Handles a notification of a method the schema does not have, in turn with
   * the other events that have a handler. @default it is skipped
   */
  readonly onExtensionNotification?: (
    input: ExtensionMessage,
  ) => Effect.Effect<unknown, unknown, R>;
}

/** By the `key` of an ask or an event. The generated `Handlers` and `EventHandlers` type them. */
export type AnyHandlers<R> = Readonly<
  Record<string, ((input: any) => Effect.Effect<unknown, any, R>) | undefined>
>;

/** A handler's failure as the peer gets it: with its code, when it has one. */
const refusal = (error: Duplex.AskRefused | AcpV2UnstableOpError): Duplex.AskRefused => {
  switch (error._tag) {
    case "AskRefused":
      return error;
    case "AcpParseError":
      return new Duplex.AskRefused({ code: -32603, message: "Internal error" });
    case "AcpConnectionError":
      return new Duplex.AskRefused({ code: -32603, message: error.message });
    case "AcpRequestFailed":
      return new Duplex.AskRefused({ code: error.code ?? -32603, message: error.message });
    default:
      return new Duplex.AskRefused({ code: error.code, message: error.message, data: error.data });
  }
};

/**
 * What handles a side's messages on `connection`. A handler can call the
 * side's own operations: they go over the connection its message came from. In
 * the handler of an event, the events before it are handled, so `drained` has
 * nothing to wait for; the connection's own would wait for the handler itself.
 */
export const bindingsOf = <Id, R>(
  side: Side<Id>,
  handlers: AnyHandlers<R>,
  connection: Duplex.Connection<AcpWireError>,
): Duplex.Bindings<Exclude<R, Id>> => {
  const answering = (handler: AnyHandlers<R>[string]) =>
    handler &&
    ((input: unknown) =>
      handler(input).pipe(
        Effect.provideService(side.connection, connection),
        Effect.mapError(refusal),
      ));
  const handling = (handler: AnyHandlers<R>[string]) =>
    handler &&
    ((input: unknown) =>
      Effect.provideService(handler(input), side.connection, {
        ...connection,
        drained: Effect.void,
      }));
  const onUnknownAsk = answering(handlers.onExtensionMethod);
  const onUnknownEvent = handling(handlers.onExtensionNotification);
  return {
    events: side.events,
    asks: side.asks,
    handlers: Object.fromEntries(side.asks.map(({ key }) => [key, answering(handlers[key])])),
    onEvent: Object.fromEntries(
      side.events.map(({ key, type }) => [type, handling(handlers[key])]),
    ),
    onUnknownAsk:
      onUnknownAsk && (({ type, payload }) => onUnknownAsk({ method: type, params: payload })),
    onUnknownEvent:
      onUnknownEvent && (({ type, payload }) => onUnknownEvent({ method: type, params: payload })),
  };
};

/**
 * A connection to `peer` in the ambient scope. It holds what the peer sends
 * until its `handle` is called. Interrupting a call sends the peer
 * `$/cancel_request`, and one from the peer interrupts the handler of its ask.
 * A line that is not JSON-RPC is skipped, as is an event that does not match
 * its schema.
 */
export const openHeld = (
  peer: "agent" | "client",
  { socket, onProblem, eventBuffer, maxMessageBytes }: OpenOptions,
): Effect.Effect<Duplex.Connection<AcpWireError>, AcpConnectionError, Scope.Scope> =>
  Effect.gen(function* () {
    const limit = MaxMessageBytes.resolve(yield* Effect.context<never>(), { maxMessageBytes });
    if (typeof limit !== "number") {
      return yield* new AcpConnectionError({ message: limit.invalid });
    }
    const onUnreadable = ({ body, cause }: { body: unknown; cause: unknown }) =>
      new AcpParseError({ body, cause });
    return yield* Duplex.open<AcpWireError>({
      holdUntilHandled: true,
      onProblem,
      eventBuffer,
      wire: Duplex.jsonRpc({
        onUnreadable,
        cancellation: { method: "$/cancel_request", idParam: "requestId" },
        surviveUnreadable: true,
      }),
      transport: yield* Duplex.lineTransport(socket, {
        onError: (cause) =>
          new AcpConnectionError({
            message:
              cause.reason._tag === "SocketCloseError"
                ? `the connection to the ${peer} closed: ${cause.reason.message}`
                : `the connection to the ${peer} failed`,
            cause,
          }),
        maxMessageBytes: limit,
      }),
      onInvalid: onUnreadable,
      skipInvalidEvents: true,
      onClosed: (by) =>
        new AcpConnectionError({
          message:
            by === "peer"
              ? `the ${peer} closed the connection`
              : `the connection to the ${peer} was closed`,
        }),
      onOverflow: (type) =>
        new AcpConnectionError({ message: `${type} messages were not read fast enough` }),
    });
  });

/** One side's connection. It opens when the layer is built and closes with the layer's scope. */
export const connectSide = <Id, R>(
  side: Side<Id>,
  options: OpenOptions,
  handlers: AnyHandlers<R>,
): Layer.Layer<Id, AcpConnectionError, Exclude<R, Id>> =>
  Layer.effect(
    side.connection,
    Effect.gen(function* () {
      const connection = yield* openHeld(side.peer, options);
      yield* connection.handle(bindingsOf(side, handlers, connection));
      return connection;
    }),
  );
