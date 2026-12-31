/**
 * What the generated ACP operations share -- hand-written: the two sides'
 * connection services, and how a refusal fails.
 */

import type * as Duplex from "@distilled.cloud/core/duplex";
import * as Context from "effect/Context";
import { AcpRequestFailed, type AcpConnectionError, type AcpParseError } from "./errors.ts";

/** What every ACP operation fails with besides its own errors. */
export type AcpOpError = AcpRequestFailed | AcpConnectionError | AcpParseError;

/** A client's connection to one agent, for every version; a client module's `connect` opens it. */
export class AcpConnection
  extends /*@__PURE__*/ Context.Service<AcpConnection, Duplex.Connection<AcpOpError>>()(
    "@distilled.cloud/acp/AcpConnection",
  ) {}

/** An agent's connection to one client, for every version; an agent module's `connect` opens it. */
export class AcpAgentConnection
  extends /*@__PURE__*/ Context.Service<AcpAgentConnection, Duplex.Connection<AcpOpError>>()(
    "@distilled.cloud/acp/AcpAgentConnection",
  ) {}

// No request timeout: a prompt turn runs as long as the agent works on it.
const protocol = <Id>(
  connection: Context.Key<Id, Duplex.Connection<AcpOpError>>,
  peer: "agent" | "client",
): Duplex.Protocol<Id, AcpOpError> => ({
  connection,
  refused: ({ type, code, message, body }) =>
    new AcpRequestFailed({ method: type, code, message, body }),
  timedOut: (type) =>
    new AcpRequestFailed({
      method: type,
      message: `the ${peer} did not answer in time`,
      body: null,
    }),
});

export const AcpProtocol = /*@__PURE__*/ protocol(AcpConnection, "agent");
export const AcpAgentProtocol = /*@__PURE__*/ protocol(AcpAgentConnection, "client");
