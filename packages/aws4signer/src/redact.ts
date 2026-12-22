import { redactError } from "@distilled.cloud/core/send";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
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

function redactFailure<E>(error: E): E;
function redactFailure(error: unknown): unknown {
  return HttpClientError.isHttpClientError(error) ? redactError(error) : error;
}

const redactResponse = (
  response: HttpClientResponse.HttpClientResponse,
): HttpClientResponse.HttpClientResponse =>
  Object.create(response, {
    request: { value: redactRequest(response.request), enumerable: true },
    stream: { get: () => Stream.mapError(response.stream, redactError) },
    arrayBuffer: { get: () => Effect.mapError(response.arrayBuffer, redactError) },
    text: { get: () => Effect.mapError(response.text, redactError) },
    json: { get: () => Effect.mapError(response.json, redactError) },
    formData: { get: () => Effect.mapError(response.formData, redactError) },
    urlParamsBody: { get: () => Effect.mapError(response.urlParamsBody, redactError) },
    upgrade: { get: () => Effect.mapError(response.upgrade, redactError) },
  });

export const redactSigned = <E, R>(
  sent: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
): Effect.Effect<HttpClientResponse.HttpClientResponse, E, R> =>
  Effect.mapBoth(sent, { onFailure: redactFailure, onSuccess: redactResponse });
