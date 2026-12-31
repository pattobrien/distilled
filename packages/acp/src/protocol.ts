/**
 * What the generated ACP operations share -- hand-written: the two sides'
 * connection services, and how a refusal fails under each schema.
 */

import type * as Duplex from "@distilled.cloud/core/duplex";
import { matchTypedError } from "@distilled.cloud/core/protocol-http";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  AcpRequestFailed,
  AcpServiceErrors,
  AcpUnstableServiceErrors,
  AcpV2ServiceErrors,
  AcpV2UnstableServiceErrors,
  type AcpConnectionError,
  type AcpParseError,
  type AcpServiceError,
  type AcpUnstableServiceError,
  type AcpV2ServiceError,
  type AcpV2UnstableServiceError,
} from "./errors.ts";

/** What a connection itself fails with. */
export type AcpWireError = AcpConnectionError | AcpParseError;
/** What any operation can fail with, whatever its schema. */
export type AcpCommonError = AcpRequestFailed | AcpWireError;

/** What every operation of the stable v1 schema fails with. */
export type AcpOpError = AcpServiceError | AcpCommonError;
/** What every operation of the unstable v1 schema fails with. */
export type AcpUnstableOpError = AcpUnstableServiceError | AcpCommonError;
/** What every operation of the stable v2 schema fails with. */
export type AcpV2OpError = AcpV2ServiceError | AcpCommonError;
/** What every operation of the unstable v2 schema fails with. */
export type AcpV2UnstableOpError = AcpV2UnstableServiceError | AcpCommonError;

/** A client's connection to one agent, for every version; a client module's `connect` opens it. */
export class AcpConnection
  extends /*@__PURE__*/ Context.Service<AcpConnection, Duplex.Connection<AcpWireError>>()(
    "@distilled.cloud/acp/AcpConnection",
  ) {}

/** An agent's connection to one client, for every version; an agent module's `connect` opens it. */
export class AcpAgentConnection
  extends /*@__PURE__*/ Context.Service<AcpAgentConnection, Duplex.Connection<AcpWireError>>()(
    "@distilled.cloud/acp/AcpAgentConnection",
  ) {}

/**
 * Waits until the `on*` handlers of events have handled every one that arrived
 * before now. An answer arrives after the events sent before it, so once
 * `prompt` returns, this waits for the updates of its turn. Events read as a
 * stream are not waited for. In the handler of an event it returns at once: the
 * events before that one are handled. The `drained` of a connection you hold
 * yourself waits there for the handler itself, so don't use it in one.
 */
export const drained: Effect.Effect<void, never, AcpConnection> = /*@__PURE__*/ Effect.flatMap(
  AcpConnection,
  (connection) => connection.drained,
);

/** {@link drained}, for an agent. */
export const agentDrained: Effect.Effect<void, never, AcpAgentConnection> =
  /*@__PURE__*/ Effect.flatMap(AcpAgentConnection, (connection) => connection.drained);

/**
 * Waits until the connection ends, and gives the error that says why: the
 * agent went away, the socket failed, a message was too large, events were not
 * handled fast enough, or our own scope closed. The `on*` handlers of events
 * have then handled every one that arrived before the end, unless our own scope
 * closed, which interrupts them. Don't wait for it in the handler of an event:
 * it waits for that handler.
 */
export const closed: Effect.Effect<AcpWireError, never, AcpConnection> =
  /*@__PURE__*/ Effect.flatMap(AcpConnection, (connection) => connection.closed);

/** {@link closed}, for an agent. */
export const agentClosed: Effect.Effect<AcpWireError, never, AcpAgentConnection> =
  /*@__PURE__*/ Effect.flatMap(AcpAgentConnection, (connection) => connection.closed);

// No request timeout: a prompt turn runs as long as the agent works on it.
const protocol = <Id, E>(
  connection: Context.Key<Id, Duplex.Connection<AcpWireError>>,
  peer: "agent" | "client",
  errors: ReadonlyArray<new (...args: any[]) => E>,
): Duplex.Protocol<Id, E | AcpCommonError> => ({
  connection,
  refused: ({ type, code, message, body }) =>
    matchTypedError(errors, 0, [{ code, message }], { body }) ??
    new AcpRequestFailed({ method: type, code, message, body }),
  timedOut: (type) =>
    new AcpRequestFailed({
      method: type,
      message: `the ${peer} did not answer in time`,
      body: null,
    }),
});

export const AcpProtocol = /*@__PURE__*/ protocol<AcpConnection, AcpServiceError>(
  AcpConnection,
  "agent",
  AcpServiceErrors,
);
export const AcpUnstableProtocol = /*@__PURE__*/ protocol<AcpConnection, AcpUnstableServiceError>(
  AcpConnection,
  "agent",
  AcpUnstableServiceErrors,
);
export const AcpV2Protocol = /*@__PURE__*/ protocol<AcpConnection, AcpV2ServiceError>(
  AcpConnection,
  "agent",
  AcpV2ServiceErrors,
);
export const AcpV2UnstableProtocol = /*@__PURE__*/ protocol<
  AcpConnection,
  AcpV2UnstableServiceError
>(AcpConnection, "agent", AcpV2UnstableServiceErrors);
export const AcpAgentProtocol = /*@__PURE__*/ protocol<AcpAgentConnection, AcpServiceError>(
  AcpAgentConnection,
  "client",
  AcpServiceErrors,
);
export const AcpAgentUnstableProtocol = /*@__PURE__*/ protocol<
  AcpAgentConnection,
  AcpUnstableServiceError
>(AcpAgentConnection, "client", AcpUnstableServiceErrors);
export const AcpAgentV2Protocol = /*@__PURE__*/ protocol<AcpAgentConnection, AcpV2ServiceError>(
  AcpAgentConnection,
  "client",
  AcpV2ServiceErrors,
);
export const AcpAgentV2UnstableProtocol = /*@__PURE__*/ protocol<
  AcpAgentConnection,
  AcpV2UnstableServiceError
>(AcpAgentConnection, "client", AcpV2UnstableServiceErrors);
