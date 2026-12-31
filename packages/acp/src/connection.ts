/**
 * An ACP connection, as a layer -- hand-written. The operations on it are
 * generated from the ACP schemas.
 *
 * The SDK never starts the agent. The caller opens the connection (a TCP or
 * unix socket, a WebSocket, or the stdio of a process it started) and passes
 * it in as an Effect `Socket`. ACP sends one JSON-RPC 2.0 message per line.
 */

import * as Duplex from "@distilled.cloud/core/duplex";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import { AcpConnectionError, AcpParseError } from "./errors.ts";
import type { AcpV2UnstableOpError } from "./protocol.ts";

/** One side of a connection: what its generated module says it can get. */
export interface Side<Id> {
  /** The service its operations use. */
  readonly connection: Context.Key<Id, Duplex.Connection<AcpConnectionError | AcpParseError>>;
  readonly peer: "agent" | "client";
  readonly events: ReadonlyArray<Duplex.Event>;
  readonly asks: ReadonlyArray<Duplex.Ask>;
}

type Handlers<R> = Readonly<
  Record<
    string,
    | ((input: any) => Effect.Effect<unknown, Duplex.AskRefused | AcpV2UnstableOpError, R>)
    | undefined
  >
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
    default:
      return new Duplex.AskRefused({ code: error.code ?? -32603, message: error.message });
  }
};

/**
 * One side's connection on `socket`. It opens when the layer is built and
 * closes with the layer's scope. Interrupting a call sends the peer
 * `$/cancel_request`, and one from the peer interrupts the handler of its ask.
 * A line that is not JSON-RPC is logged and skipped. A handler can call the side's own operations:
 * they go over the connection its ask came from.
 */
export const connectSide = <Id, R>(
  side: Side<Id>,
  socket: Socket.Socket,
  handlers: Handlers<R>,
): Layer.Layer<Id, AcpConnectionError, Exclude<R, Id>> =>
  Layer.effect(
    side.connection,
    Effect.gen(function* () {
      const opened = yield* Deferred.make<Duplex.Connection<AcpConnectionError | AcpParseError>>();
      const answering = (handler: NonNullable<Handlers<R>[string]>) => (input: unknown) =>
        Effect.flatMap(Deferred.await(opened), (connection) =>
          handler(input).pipe(
            Effect.provideService(side.connection, connection),
            Effect.mapError(refusal),
          ),
        );
      const onUnreadable = ({ body, cause }: { body: unknown; cause: unknown }) =>
        new AcpParseError({ body, cause });
      const connection = yield* Duplex.open<AcpConnectionError | AcpParseError, Exclude<R, Id>>({
        events: side.events,
        asks: side.asks,
        handlers: Object.fromEntries(
          Object.entries(handlers).map(([key, handler]) => [
            key,
            handler === undefined ? undefined : answering(handler),
          ]),
        ),
        wire: Duplex.jsonRpc({
          onUnreadable,
          cancellation: { method: "$/cancel_request", idParam: "requestId" },
          surviveUnreadable: true,
        }),
        transport: yield* Duplex.lineTransport(socket, {
          onError: (cause) =>
            new AcpConnectionError({
              message: `the connection to the ${side.peer} failed`,
              cause,
            }),
        }),
        onInvalid: onUnreadable,
        skipInvalidEvents: true,
        onClosed: () =>
          new AcpConnectionError({ message: `the ${side.peer} closed the connection` }),
        onOverflow: (type) =>
          new AcpConnectionError({ message: `${type} messages were not read fast enough` }),
      });
      yield* Deferred.succeed(opened, connection);
      return connection;
    }),
  );
