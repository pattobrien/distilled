/**
 * ACP error types -- hand-written.
 */

import * as Category from "@distilled.cloud/core/category";
import * as Schema from "@distilled.cloud/core/schema-lite-typed";
import * as T from "@distilled.cloud/core/trait";

/** A message from the peer that is not JSON-RPC, or does not match its schema. */
export class AcpParseError
  extends /*@__PURE__*/ Schema.TaggedError<AcpParseError>()("AcpParseError", {
    body: Schema.Unknown,
    cause: Schema.Unknown,
  }).pipe(Category.withParseError) {}

/**
 * The peer answered a request with a JSON-RPC error whose code has no class
 * below.
 */
export class AcpRequestFailed
  extends /*@__PURE__*/ Schema.TaggedError<AcpRequestFailed>()("AcpRequestFailed", {
    method: Schema.String,
    code: /*@__PURE__*/ Schema.optional(Schema.Number),
    message: Schema.String,
    body: Schema.Unknown,
  }) {}

/** The connection to the peer failed or closed. */
export class AcpConnectionError
  extends /*@__PURE__*/ Schema.TaggedError<AcpConnectionError>()("AcpConnectionError", {
    message: Schema.String,
    cause: /*@__PURE__*/ Schema.optional(Schema.Unknown),
  }) {}

/** The agent answered `initialize` with a protocol version that `negotiate` was not given. */
export class AcpVersionNotSupported
  extends /*@__PURE__*/ Schema.TaggedError<AcpVersionNotSupported>()("AcpVersionNotSupported", {
    message: Schema.String,
    answered: Schema.Number,
    supported: /*@__PURE__*/ Schema.Array(Schema.Number),
  }) {}

const wireError = {
  code: Schema.Number,
  message: Schema.String,
  data: /*@__PURE__*/ Schema.optional(Schema.Unknown),
};

/** -32700: the peer received invalid JSON. */
export class InvalidJson
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InvalidJson>()("InvalidJson", wireError).pipe(Category.withBadRequestError),
    [{ code: -32700 }],
  ) {}

/** -32600: the message was not a valid request object. */
export class InvalidRequest
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InvalidRequest>()("InvalidRequest", wireError).pipe(
      Category.withBadRequestError,
    ),
    [{ code: -32600 }],
  ) {}

/** -32601: the method does not exist or is not available. */
export class MethodNotFound
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<MethodNotFound>()("MethodNotFound", wireError).pipe(
      Category.withBadRequestError,
    ),
    [{ code: -32601 }],
  ) {}

/** -32602: invalid method parameters. */
export class InvalidParams
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InvalidParams>()("InvalidParams", wireError).pipe(
      Category.withBadRequestError,
    ),
    [{ code: -32602 }],
  ) {}

/** -32603: internal JSON-RPC error. */
export class InternalError
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InternalError>()("InternalError", wireError).pipe(Category.withServerError),
    [{ code: -32603 }],
  ) {}

/** -32800: the request was cancelled. */
export class RequestCancelled
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<RequestCancelled>()("RequestCancelled", wireError).pipe(
      Category.withAbortedError,
    ),
    [{ code: -32800 }],
  ) {}

/** -32000: authentication is required before this operation. */
export class AuthenticationRequired
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<AuthenticationRequired>()("AuthenticationRequired", wireError).pipe(
      Category.withAuthError,
    ),
    [{ code: -32000 }],
  ) {}

/** -32002: a resource, such as a session, was not found. */
export class ResourceNotFound
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<ResourceNotFound>()("ResourceNotFound", wireError).pipe(
      Category.withNotFoundError,
    ),
    [{ code: -32002 }],
  ) {}

/** -32022: (v2) the agent supports no protocol version at or below the requested one. */
export class UnsupportedProtocolVersion
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<UnsupportedProtocolVersion>()("UnsupportedProtocolVersion", wireError).pipe(
      Category.withBadRequestError,
    ),
    [{ code: -32022 }],
  ) {}

/** -32003: (unstable) a quota limit was reached. */
export class QuotaExceeded
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<QuotaExceeded>()("QuotaExceeded", wireError).pipe(Category.withQuotaError),
    [{ code: -32003 }],
  ) {}

/** -32004: (unstable) the receiver, or a service it depends on, is at capacity. */
export class Overloaded
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<Overloaded>()("Overloaded", wireError).pipe(
      Category.withServerError,
      /*@__PURE__*/ Category.withRetryable(),
    ),
    [{ code: -32004 }],
  ) {}

/** What any request of the stable v1 schema may be refused with. */
export const AcpServiceErrors = [
  InvalidJson,
  InvalidRequest,
  MethodNotFound,
  InvalidParams,
  InternalError,
  RequestCancelled,
  AuthenticationRequired,
  ResourceNotFound,
] as const;
export type AcpServiceError = InstanceType<(typeof AcpServiceErrors)[number]>;

/** What any request of the stable v2 schema may be refused with. */
export const AcpV2ServiceErrors = [...AcpServiceErrors, UnsupportedProtocolVersion] as const;
export type AcpV2ServiceError = InstanceType<(typeof AcpV2ServiceErrors)[number]>;

/** What any request of the unstable v1 schema may be refused with. */
export const AcpUnstableServiceErrors = [...AcpServiceErrors, QuotaExceeded, Overloaded] as const;
export type AcpUnstableServiceError = InstanceType<(typeof AcpUnstableServiceErrors)[number]>;

/** What any request of the unstable v2 schema may be refused with. */
export const AcpV2UnstableServiceErrors = [
  ...AcpV2ServiceErrors,
  QuotaExceeded,
  Overloaded,
] as const;
export type AcpV2UnstableServiceError = InstanceType<(typeof AcpV2UnstableServiceErrors)[number]>;
