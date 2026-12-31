/**
 * A connection to an ACP agent, as a layer -- hand-written. The operations on
 * it are generated from the ACP schemas, and each version's `connect` is in
 * its own folder.
 *
 * The SDK never starts the agent. The caller opens the connection (a TCP or
 * unix socket, a WebSocket, or the stdio of a process it started) and passes
 * it in as an Effect `Socket`. ACP sends one JSON-RPC 2.0 message per line.
 */

import * as Duplex from "@distilled.cloud/core/duplex";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Socket from "effect/socket/Socket";
import { AcpConnectionError, AcpParseError } from "./errors.ts";
import { AcpConnection } from "./protocol.ts";

/** What the agent can send in one version of ACP, from its generated module. */
export interface AgentMessages {
  readonly events: ReadonlyArray<Duplex.Event>;
  readonly asks: ReadonlyArray<Duplex.Ask>;
}

/** The connection of every version's `connect`. */
export const connectAgent = <R>(
  { events, asks }: AgentMessages,
  socket: Socket.Socket,
  handlers: Duplex.Handlers<R>,
): Layer.Layer<AcpConnection, AcpConnectionError, R> =>
  Layer.effect(
    AcpConnection,
    Effect.gen(function* () {
      const onUnreadable = ({ body, cause }: { body: unknown; cause: unknown }) =>
        new AcpParseError({ body, cause });
      return yield* Duplex.open<AcpConnectionError | AcpParseError, R>({
        events,
        asks,
        handlers,
        wire: Duplex.jsonRpc({ onUnreadable }),
        transport: yield* Duplex.lineTransport(socket, {
          onError: (cause) =>
            new AcpConnectionError({ message: "the connection to the agent failed", cause }),
        }),
        onInvalid: onUnreadable,
        onClosed: () => new AcpConnectionError({ message: "the agent closed the connection" }),
        onOverflow: (type) =>
          new AcpConnectionError({ message: `${type} messages were not read fast enough` }),
      });
    }),
  );
