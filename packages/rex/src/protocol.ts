import type { ProtocolViolation, TransportClosed } from "@distilled.cloud/core/jsonrpc-peer";
import { unwrapRedactedDeep } from "@distilled.cloud/core/plain-values";
import type {
  CallProtocol,
  DeclaredError,
  DeclaredErrorClass,
  ErrorOf,
  Operation,
} from "@distilled.cloud/core/protocol";
import {
  type InvalidInput,
  mapKeys,
  mapsVerbatim,
  matchesExpression,
} from "@distilled.cloud/core/protocol-http";
import { validateSuccess } from "@distilled.cloud/core/protocol-rest";
import { SdkError } from "@distilled.cloud/core/sdk-error";
import { getErrorMatchers } from "@distilled.cloud/core/trait";
import * as Effect from "effect/Effect";
import type * as AST from "effect/SchemaAST";
import { recordResponseSeq, RexConnection } from "./connection.ts";
import {
  RexErrorResponse,
  RexParseError,
  type RexServiceError,
  UnknownRexError,
} from "./errors.ts";

export {
  API_REVISION,
  check,
  connect,
  CONTROL_PATH,
  CONTROL_SUBPROTOCOL,
  DEFAULT_MAX_BUFFERED_EVENTS,
  rawEvents,
  layer,
  openWebSocket,
  RexConnection,
  withResponseSeq,
  type Carrier,
  type ClientInfo,
  type Config,
  type ConnectError,
  type Connection,
  type ConnectOptions,
  type EventStreamError,
  type OpenWebSocketOptions,
  type RawEvent,
  type RawResponse,
  type RequestError,
  type SocketConfig,
  type UrlConfig,
  type Welcome,
} from "./connection.ts";

const noMethod = /*@__PURE__*/ new SdkError({ message: "a Rex operation without a method" });

const STATUS_FALLBACK: ReadonlyMap<number, string> = /*@__PURE__*/ new Map([
  [400, "bad_request"],
  [404, "not_found"],
  [409, "conflict"],
  [413, "too_large"],
  [500, "internal"],
  [504, "timeout"],
]);

const encode = (ast: AST.AST, value: unknown): unknown => {
  const plain = unwrapRedactedDeep(value);
  return mapsVerbatim(ast, "encode") ? plain : mapKeys(ast, plain, "encode");
};

const codeOf = (cls: DeclaredErrorClass): string | undefined => {
  for (const matcher of getErrorMatchers(cls) ?? []) {
    const code = matcher.body?.["/code"];
    if (typeof code === "string") return code;
  }
  return undefined;
};

const matching = (
  errors: ReadonlyArray<DeclaredErrorClass>,
  error: RexErrorResponse,
): DeclaredErrorClass | undefined => {
  const body = { code: error.code, message: error.message, status: error.status };
  const matches = errors.filter((cls) =>
    (getErrorMatchers(cls) ?? []).some((matcher) =>
      matchesExpression(matcher, undefined, error.status, error.message, { body }),
    ),
  );
  return matches.find((cls) => codeOf(cls) === error.code) ?? matches[0];
};

const declared = (
  operation: Operation,
  method: string,
  error: RexErrorResponse,
): DeclaredError | UnknownRexError => {
  const fallback = STATUS_FALLBACK.get(error.status);
  const cls =
    matching(operation.errors, error) ??
    (fallback === undefined
      ? undefined
      : operation.errors.find((candidate) => codeOf(candidate) === fallback));
  const fields = { code: error.code, message: error.message, status: error.status };
  return cls === undefined ? new UnknownRexError({ method, ...fields }) : new cls(fields);
};

const call = (operation: Operation, input: unknown) =>
  Effect.gen(function* () {
    const method = operation.config.operationName;
    if (method === undefined) return yield* noMethod;
    const connection = yield* Effect.service(RexConnection);
    const { seq, payload } = yield* Effect.mapError(
      connection.request(method, encode(operation.inputAst, input)),
      (error) => (error instanceof RexErrorResponse ? declared(operation, method, error) : error),
    );
    yield* recordResponseSeq(seq);
    return yield* validateSuccess(
      operation.outputAst,
      { value: mapKeys(operation.outputAst, payload, "decode"), body: payload, nonJson: false },
      (info) => new RexParseError(info),
    );
  });

export const RexProtocol = { call } satisfies CallProtocol<unknown, unknown>;

export type RexProtocolError = ErrorOf<typeof RexProtocol>;

export type RexOpError = RexServiceError | RexProtocolError;

export type RexNotificationError = TransportClosed | InvalidInput | SdkError;

export type RexHandlerError = RexOpError | RexNotificationError | ProtocolViolation;
