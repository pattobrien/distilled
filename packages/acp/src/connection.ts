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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import { AcpConnectionError, AcpParseError } from "./errors.ts";
import type { AcpOpError } from "./protocol.ts";

/** One side of a connection: what its generated module says it can get. */
export interface Side<Id> {
  /** The service its operations use. */
  readonly connection: Context.Key<Id, Duplex.Connection<AcpOpError>>;
  readonly peer: "agent" | "client";
  readonly events: ReadonlyArray<Duplex.Event>;
  readonly asks: ReadonlyArray<Duplex.Ask>;
}

type Handlers<R> = Readonly<
  Record<string, ((input: any) => Effect.Effect<unknown, Duplex.AskRefused, R>) | undefined>
>;

/**
 * One side's connection on `socket`. It opens when the layer is built and
 * closes with the layer's scope. Interrupting a call sends the peer
 * `$/cancel_request`, and one from the peer interrupts the handler of its ask.
 * A line that is not JSON-RPC is logged and skipped.
 */
export const connectSide = <Id, R>(
  side: Side<Id>,
  socket: Socket.Socket,
  handlers: Handlers<R>,
): Layer.Layer<Id, AcpConnectionError, R> =>
  Layer.effect(
    side.connection,
    Effect.gen(function* () {
      const onUnreadable = ({ body, cause }: { body: unknown; cause: unknown }) =>
        new AcpParseError({ body, cause });
      return yield* Duplex.open<AcpConnectionError | AcpParseError, R>({
        events: side.events,
        asks: side.asks,
        handlers,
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
    }),
  );
