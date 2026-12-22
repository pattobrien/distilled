import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as Record from "effect/Record";
import * as Stream from "effect/Stream";

const SIGNED_HEADERS = ["authorization", "x-amz-security-token"];
const SIGNED_PARAMS = ["X-Amz-Signature", "X-Amz-Credential", "X-Amz-Security-Token"];

const redactUrl = (url: string) => UrlParams.redactUrl(url, SIGNED_PARAMS);

const redactRequest = (
  request: HttpClientRequest.HttpClientRequest,
): HttpClientRequest.HttpClientRequest =>
  HttpClientRequest.makeWith(
    request.method,
    redactUrl(request.url),
    request.urlParams,
    request.hash,
    Headers.fromInput(Record.map(Headers.redact(request.headers, SIGNED_HEADERS), String)),
    request.body,
  );

const redactCause = (cause: unknown): unknown =>
  cause instanceof Error &&
  "path" in cause &&
  typeof cause.path === "string" &&
  redactUrl(cause.path) !== cause.path
    ? Object.create(Object.getPrototypeOf(cause), {
        ...Object.getOwnPropertyDescriptors(cause),
        path: { value: redactUrl(cause.path), enumerable: true },
      })
    : cause;

const detachedResponse = (
  request: HttpClientRequest.HttpClientRequest,
  { status, headers, cookies, remoteAddress }: HttpClientResponse.HttpClientResponse,
): HttpClientResponse.HttpClientResponse =>
  Object.create(HttpClientResponse.fromWeb(request, new Response(null)), {
    status: { value: status, enumerable: true },
    headers: { value: headers, enumerable: true },
    cookies: { value: cookies, enumerable: true },
    remoteAddress: { value: remoteAddress, enumerable: true },
  });

const requestReasons = {
  TransportError: HttpClientError.TransportError,
  EncodeError: HttpClientError.EncodeError,
  InvalidUrlError: HttpClientError.InvalidUrlError,
};

const responseReasons = {
  StatusCodeError: HttpClientError.StatusCodeError,
  DecodeError: HttpClientError.DecodeError,
  EmptyBodyError: HttpClientError.EmptyBodyError,
};

const redactClientError = ({
  reason,
}: HttpClientError.HttpClientError): HttpClientError.HttpClientError => {
  const request = redactRequest(reason.request);
  const props = {
    request,
    ...(reason.cause === undefined ? {} : { cause: redactCause(reason.cause) }),
    ...(reason.description === undefined ? {} : { description: reason.description }),
  };
  return new HttpClientError.HttpClientError({
    reason:
      "response" in reason
        ? new responseReasons[reason._tag]({
            ...props,
            response: detachedResponse(request, reason.response),
          })
        : new requestReasons[reason._tag](props),
  });
};

function redactError<E>(error: E): E;
function redactError(error: unknown): unknown {
  return HttpClientError.isHttpClientError(error) ? redactClientError(error) : error;
}

const redactResponse = (
  response: HttpClientResponse.HttpClientResponse,
): HttpClientResponse.HttpClientResponse =>
  Object.create(response, {
    request: { value: redactRequest(response.request), enumerable: true },
    stream: { get: () => Stream.mapError(response.stream, redactClientError) },
    arrayBuffer: { get: () => Effect.mapError(response.arrayBuffer, redactClientError) },
    text: { get: () => Effect.mapError(response.text, redactClientError) },
    json: { get: () => Effect.mapError(response.json, redactClientError) },
    formData: { get: () => Effect.mapError(response.formData, redactClientError) },
    urlParamsBody: { get: () => Effect.mapError(response.urlParamsBody, redactClientError) },
    upgrade: { get: () => Effect.mapError(response.upgrade, redactClientError) },
  });

export const redactSigned = <E, R>(
  sent: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
): Effect.Effect<HttpClientResponse.HttpClientResponse, E, R> =>
  Effect.mapBoth(sent, { onFailure: redactError, onSuccess: redactResponse });
