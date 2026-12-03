import * as EffectConfig from "@distilled.cloud/core/config";
import { ConfigError } from "@distilled.cloud/core/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

export const WIRE_REVISION_HEADER = "executor-wire-revision";
export const WIRE_REVISION = "1";

const RESERVED_HEADERS = new Set(["authorization", WIRE_REVISION_HEADER]);

export interface Config {
  readonly apiKey: Redacted.Redacted<string>;
  readonly apiBaseUrl: string;
  readonly headers: Readonly<Record<string, Redacted.Redacted<string>>>;
}

export class Credentials
  extends /*@__PURE__*/ Context.Service<Credentials, Effect.Effect<Config>>()(
    "ExecutorCredentials",
  ) {}

export const normalizeBaseUrl = (baseUrl: string): string => baseUrl.replace(/\/+$/, "");

const resolve = (config: {
  readonly apiKey: Redacted.Redacted<string>;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, Redacted.Redacted<string>>>;
}): Effect.Effect<Config, ConfigError> => {
  const headers = config.headers ?? {};
  const reserved = Object.keys(headers).filter((name) => RESERVED_HEADERS.has(name.toLowerCase()));
  return reserved.length > 0
    ? Effect.fail(
        new ConfigError({
          message: `Executor credentials set ${reserved.join(", ")} themselves; remove it from headers`,
        }),
      )
    : Effect.succeed({
        apiKey: config.apiKey,
        apiBaseUrl: normalizeBaseUrl(config.baseUrl),
        headers,
      });
};

export const fromApiKey = (config: {
  readonly apiKey: Redacted.Redacted<string>;
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, Redacted.Redacted<string>>>;
}): Layer.Layer<Credentials, ConfigError> =>
  Layer.effect(
    Credentials,
    Effect.map(resolve(config), (resolved) => Effect.succeed(resolved)),
  );

const envConfig = /*@__PURE__*/ EffectConfig.all({
  apiKey: /*@__PURE__*/ EffectConfig.Redacted("EXECUTOR_API_KEY"),
  baseUrl: /*@__PURE__*/ EffectConfig.String("EXECUTOR_URL"),
});

export const CredentialsFromEnv: Layer.Layer<Credentials, ConfigError> = /*@__PURE__*/ Layer.effect(
  Credentials,
  /*@__PURE__*/ envConfig.pipe(
    /*@__PURE__*/ Effect.mapError(
      () =>
        new ConfigError({
          message: "EXECUTOR_URL and EXECUTOR_API_KEY environment variables are required",
        }),
    ),
    /*@__PURE__*/ Effect.flatMap(resolve),
    /*@__PURE__*/ Effect.map((resolved) => Effect.succeed(resolved)),
  ),
);
