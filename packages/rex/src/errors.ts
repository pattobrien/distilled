import * as Category from "@distilled.cloud/core/category";
import * as Schema from "@distilled.cloud/core/schema-lite-typed";
import * as T from "@distilled.cloud/core/trait";

export class RexParseError
  extends /*@__PURE__*/ Schema.TaggedError<RexParseError>()("RexParseError", {
    body: Schema.Unknown,
    cause: Schema.Unknown,
  }).pipe(Category.withParseError) {}

export class RexEventDecodeError
  extends /*@__PURE__*/ Schema.TaggedError<RexEventDecodeError>()("RexEventDecodeError", {
    seq: Schema.Number,
    message: Schema.String,
    received: Schema.Unknown,
  }).pipe(Category.withParseError) {}

export class RexEventsDropped
  extends /*@__PURE__*/ Schema.TaggedError<RexEventsDropped>()("RexEventsDropped", {
    message: Schema.String,
    seq: Schema.Number,
    capacity: Schema.Number,
  }) {}

export class UnknownRexError
  extends /*@__PURE__*/ Schema.TaggedError<UnknownRexError>()("UnknownRexError", {
    method: Schema.String,
    code: Schema.String,
    message: Schema.String,
    status: Schema.Number,
  }) {}

export class RexErrorResponse
  extends /*@__PURE__*/ Schema.TaggedError<RexErrorResponse>()("RexErrorResponse", {
    code: Schema.String,
    message: Schema.String,
    status: Schema.Number,
  }) {}

export class RexHandshakeFailed
  extends /*@__PURE__*/ Schema.TaggedError<RexHandshakeFailed>()("RexHandshakeFailed", {
    message: Schema.String,
    closeCode: /*@__PURE__*/ Schema.optional(Schema.Number),
    closeReason: /*@__PURE__*/ Schema.optional(Schema.String),
  }).pipe(Category.withNetworkError) {}

const wireError = {
  code: Schema.String,
  message: Schema.String,
  status: Schema.Number,
};

const code = (value: string): ReadonlyArray<T.ErrorMatcher> => [{ body: { "/code": value } }];

export class BadRequest
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<BadRequest>()("BadRequest", wireError).pipe(Category.withBadRequestError),
    code("bad_request"),
  ) {}

export class NotFound
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<NotFound>()("NotFound", wireError).pipe(Category.withNotFoundError),
    code("not_found"),
  ) {}

export class MethodNotFound
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<MethodNotFound>()("MethodNotFound", wireError).pipe(
      Category.withBadRequestError,
    ),
    code("method_not_found"),
  ) {}

export class SessionNotFound
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<SessionNotFound>()("SessionNotFound", wireError).pipe(
      Category.withNotFoundError,
    ),
    code("session_not_found"),
  ) {}

export class Conflict
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<Conflict>()("Conflict", wireError).pipe(Category.withConflictError),
    code("conflict"),
  ) {}

export class NotSupported
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<NotSupported>()("NotSupported", wireError).pipe(
      Category.withBadRequestError,
    ),
    code("not_supported"),
  ) {}

export class Refused
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<Refused>()("Refused", wireError).pipe(Category.withAbortedError),
    code("refused"),
  ) {}

export class ClientUnavailable
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<ClientUnavailable>()("ClientUnavailable", wireError).pipe(
      Category.withConflictError,
    ),
    code("client_unavailable"),
  ) {}

export class TooLarge
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<TooLarge>()("TooLarge", wireError).pipe(Category.withBadRequestError),
    code("too_large"),
  ) {}

export class RevisionTooLow
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<RevisionTooLow>()("RevisionTooLow", wireError).pipe(
      Category.withBadRequestError,
    ),
    code("revision_too_low"),
  ) {}

export class Timeout
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<Timeout>()("Timeout", wireError).pipe(Category.withTimeoutError),
    code("timeout"),
  ) {}

export class InternalError
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InternalError>()("InternalError", wireError).pipe(Category.withServerError),
    code("internal"),
  ) {}

export class BlockUnavailable
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<BlockUnavailable>()("BlockUnavailable", wireError).pipe(
      Category.withConflictError,
    ),
    code("block_unavailable"),
  ) {}

export const RexServiceErrors = [
  BadRequest,
  NotFound,
  MethodNotFound,
  SessionNotFound,
  Conflict,
  NotSupported,
  Refused,
  ClientUnavailable,
  TooLarge,
  RevisionTooLow,
  Timeout,
  InternalError,
  BlockUnavailable,
] as const;
export type RexServiceError = InstanceType<(typeof RexServiceErrors)[number]>;
