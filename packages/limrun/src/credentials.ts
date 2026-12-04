/**
 * Limrun credentials -- hand-written.
 *
 * The `Credentials` service resolves `{ apiKey, baseUrl, stsBaseUrl }` per
 * request; the protocol sends the key as `Authorization: Bearer <key>`. The
 * env names match Limrun's official clients: `LIM_API_KEY`, `LIMRUN_BASE_URL`
 * for the control plane and `LIMRUN_STS_BASE_URL` for the token service that
 * serves access tokens.
 */
import * as EffectConfig from "@distilled.cloud/core/config";
import { ConfigError } from "@distilled.cloud/core/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

/** Limrun's control-plane API. */
export const DEFAULT_BASE_URL = "https://api.limrun.com";

/** Limrun's token service, which creates and revokes access tokens. */
export const DEFAULT_STS_BASE_URL = "https://sts.limrun.com";

export interface Config {
  readonly apiKey: Redacted.Redacted<string>;
  /** Control-plane base URL, without a trailing slash. */
  readonly baseUrl: string;
  /** Token-service base URL, without a trailing slash. */
  readonly stsBaseUrl: string;
}

export class Credentials
  extends /*@__PURE__*/ Context.Service<Credentials, Effect.Effect<Config>>()(
    "LimrunCredentials",
  ) {}

const trimUrl = (url: string): string => url.replace(/\/+$/, "");

const envConfig = /*@__PURE__*/ EffectConfig.all({
  apiKey: /*@__PURE__*/ EffectConfig.Redacted("LIM_API_KEY"),
  baseUrl: /*@__PURE__*/ EffectConfig.String("LIMRUN_BASE_URL").pipe(
    /*@__PURE__*/ EffectConfig.withDefault(DEFAULT_BASE_URL),
  ),
  stsBaseUrl: /*@__PURE__*/ EffectConfig.String("LIMRUN_STS_BASE_URL").pipe(
    /*@__PURE__*/ EffectConfig.withDefault(DEFAULT_STS_BASE_URL),
  ),
});

/**
 * Reads `LIM_API_KEY` (required), `LIMRUN_BASE_URL` and
 * `LIMRUN_STS_BASE_URL` (optional).
 *
 * Its configuration is read and checked once, when the layer is built: a
 * problem there fails the layer with `ConfigError`.
 */
export const CredentialsFromEnv: Layer.Layer<Credentials, ConfigError> = /*@__PURE__*/ Layer.effect(
  Credentials,
  /*@__PURE__*/ Effect.map(
    /*@__PURE__*/ envConfig.pipe(
      /*@__PURE__*/ Effect.map(({ apiKey, baseUrl, stsBaseUrl }) => ({
        apiKey,
        baseUrl: trimUrl(baseUrl),
        stsBaseUrl: trimUrl(stsBaseUrl),
      })),
      /*@__PURE__*/ Effect.mapError(
        () => new ConfigError({ message: "LIM_API_KEY environment variable is required" }),
      ),
    ),
    (config) => Effect.succeed(config),
  ),
);

/** Credentials from a redacted API key and optional base URLs. */
export const fromApiKey = (config: {
  readonly apiKey: Redacted.Redacted<string>;
  readonly baseUrl?: string;
  readonly stsBaseUrl?: string;
}): Layer.Layer<Credentials> =>
  Layer.succeed(
    Credentials,
    Effect.succeed({
      apiKey: config.apiKey,
      baseUrl: trimUrl(config.baseUrl ?? DEFAULT_BASE_URL),
      stsBaseUrl: trimUrl(config.stsBaseUrl ?? DEFAULT_STS_BASE_URL),
    }),
  );
