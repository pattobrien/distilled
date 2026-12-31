import * as Category from "@distilled.cloud/core/category";
import * as Schema from "@distilled.cloud/core/schema-lite-typed";
import * as T from "@distilled.cloud/core/trait";

export class HerdrConnectFailed
  extends /*@__PURE__*/ Schema.TaggedError<HerdrConnectFailed>()("HerdrConnectFailed", {
    message: Schema.String,
    socketPath: Schema.String,
    cause: Schema.Unknown,
  }).pipe(Category.withNetworkError) {}

export class HerdrWriteFailed
  extends /*@__PURE__*/ Schema.TaggedError<HerdrWriteFailed>()("HerdrWriteFailed", {
    message: Schema.String,
    method: Schema.String,
    cause: Schema.Unknown,
  }).pipe(Category.withNetworkError) {}

export class HerdrConnectionClosed
  extends /*@__PURE__*/ Schema.TaggedError<HerdrConnectionClosed>()("HerdrConnectionClosed", {
    message: Schema.String,
    method: Schema.String,
    cause: Schema.Unknown,
  }).pipe(Category.withNetworkError) {}

export class HerdrIdMismatch
  extends /*@__PURE__*/ Schema.TaggedError<HerdrIdMismatch>()("HerdrIdMismatch", {
    message: Schema.String,
    method: Schema.String,
    sent: Schema.String,
    received: Schema.String,
  }).pipe(Category.withParseError) {}

export class HerdrParseError
  extends /*@__PURE__*/ Schema.TaggedError<HerdrParseError>()("HerdrParseError", {
    body: Schema.Unknown,
    cause: Schema.Unknown,
  }).pipe(Category.withParseError) {}

export class UnknownHerdrError
  extends /*@__PURE__*/ Schema.TaggedError<UnknownHerdrError>()("UnknownHerdrError", {
    method: Schema.String,
    code: Schema.String,
    message: Schema.String,
  }) {}

const code = (value: string): ReadonlyArray<T.ErrorMatcher> => [{ body: { "/code": value } }];

export class InvalidRequest
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InvalidRequest>()("InvalidRequest", { message: Schema.String }).pipe(
      Category.withBadRequestError,
    ),
    code("invalid_request"),
  ) {}

export class ServerUnavailable
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<ServerUnavailable>()("ServerUnavailable", { message: Schema.String }).pipe(
      Category.withServerError,
    ),
    code("server_unavailable"),
  ) {}

export class InternalError
  extends /*@__PURE__*/ T.applyErrorMatchers(
    Schema.TaggedError<InternalError>()("InternalError", { message: Schema.String }).pipe(
      Category.withServerError,
    ),
    code("internal_error"),
  ) {}

export const HerdrServiceErrors = [InvalidRequest, ServerUnavailable, InternalError] as const;
export type HerdrServiceError = InstanceType<(typeof HerdrServiceErrors)[number]>;
