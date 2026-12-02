import type * as API from "@distilled.cloud/core/api";
import type { ConfigError } from "@distilled.cloud/core/errors";
import { makeRestProtocol } from "@distilled.cloud/core/protocol-rest";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { Credentials, WIRE_REVISION, WIRE_REVISION_HEADER, type Config } from "./credentials.ts";
import { type API_ERRORS, ExecutorParseError, UnknownExecutorError } from "./errors.ts";

export type ExecutorOpError =
  | InstanceType<(typeof API_ERRORS)[number]>
  | UnknownExecutorError
  | ConfigError
  | HttpClientError.HttpClientError
  | ExecutorParseError;

export type ExecutorOpContext = Credentials | HttpClient.HttpClient;

const errorEnvelope = (body: unknown) =>
  typeof body === "object" && body !== null
    ? {
        code: "_tag" in body && typeof body._tag === "string" ? body._tag : undefined,
        message: "message" in body && typeof body.message === "string" ? body.message : undefined,
      }
    : undefined;

export const ExecutorProtocol: Layer.Layer<API.Protocol> = makeRestProtocol<Config>({
  credentials: Effect.flatMap(Credentials, (resolve) => resolve),
  baseUrl: (creds) => creds.apiBaseUrl,
  headers: (creds) => ({
    ...Object.fromEntries(
      Object.entries(creds.headers).map(([name, value]) => [name, Redacted.value(value)]),
    ),
    Authorization: `Bearer ${Redacted.value(creds.apiKey)}`,
    [WIRE_REVISION_HEADER]: WIRE_REVISION,
  }),
  errorEnvelope,
  unknownError: ({ code, message, body }) =>
    new UnknownExecutorError({
      code: typeof code === "string" ? code : code !== undefined ? String(code) : undefined,
      message,
      body,
    }),
  parseError: ({ body, cause }) => new ExecutorParseError({ body, cause }),
});
