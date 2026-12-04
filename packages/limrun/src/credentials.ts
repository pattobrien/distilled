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

// =============================================================================
// Guest API: one macOS instance
// =============================================================================

export interface InstanceConnectionConfig {
  /** The instance's guest API root (`status.apiUrl`), without a trailing slash. */
  readonly apiUrl: string;
  /** The instance's control token (`status.token`), sent as `Authorization: Bearer`. */
  readonly token: Redacted.Redacted<string>;
}

/**
 * The macOS instance the guest API (`@distilled.cloud/limrun/macos`)
 * addresses, resolved per request like {@link Credentials}, so a layer can
 * hand out a fresh token. Provide it around the calls for one instance.
 */
export class InstanceConnection
  extends /*@__PURE__*/ Context.Service<
    InstanceConnection,
    Effect.Effect<InstanceConnectionConfig>
  >()("LimrunInstanceConnection") {}

const isHttpUrl = (value: string): boolean =>
  URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);

/**
 * Addresses the guest API calls below it to one instance. The URL is
 * checked once, when the layer is built: one that is not an http(s) URL
 * fails with `ConfigError`.
 */
export const instanceConnection = (
  config: InstanceConnectionConfig,
): Layer.Layer<InstanceConnection, ConfigError> =>
  Layer.effect(
    InstanceConnection,
    isHttpUrl(config.apiUrl)
      ? Effect.succeed(Effect.succeed({ apiUrl: trimUrl(config.apiUrl), token: config.token }))
      : Effect.fail(new ConfigError({ message: "Limrun instance apiUrl must be an http(s) URL" })),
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

// =============================================================================
// Token service: workload identity federation
// =============================================================================

export interface TokenServiceConfig {
  /** Token-service base URL, without a trailing slash. */
  readonly stsBaseUrl: string;
}

/**
 * The token service the workload-identity exchange (`@distilled.cloud/limrun/sts`)
 * calls. The exchange sends no Limrun credential, so it needs only this URL.
 */
export class TokenService
  extends /*@__PURE__*/ Context.Service<TokenService, Effect.Effect<TokenServiceConfig>>()(
    "LimrunTokenService",
  ) {}

/**
 * Addresses the token exchange to `stsBaseUrl` (default
 * {@link DEFAULT_STS_BASE_URL}). A URL that is not http(s) fails the layer
 * with `ConfigError`.
 */
export const tokenService = (
  config: { readonly stsBaseUrl?: string } = {},
): Layer.Layer<TokenService, ConfigError> => {
  const stsBaseUrl = config.stsBaseUrl ?? DEFAULT_STS_BASE_URL;
  return Layer.effect(
    TokenService,
    isHttpUrl(stsBaseUrl)
      ? Effect.succeed(Effect.succeed({ stsBaseUrl: trimUrl(stsBaseUrl) }))
      : Effect.fail(new ConfigError({ message: "Limrun stsBaseUrl must be an http(s) URL" })),
  );
};

/** Reads `LIMRUN_STS_BASE_URL` (optional). */
export const TokenServiceFromEnv: Layer.Layer<TokenService, ConfigError> =
  /*@__PURE__*/ Layer.unwrap(
    /*@__PURE__*/ EffectConfig.String("LIMRUN_STS_BASE_URL").pipe(
      /*@__PURE__*/ EffectConfig.withDefault(DEFAULT_STS_BASE_URL),
      /*@__PURE__*/ Effect.map((stsBaseUrl) => tokenService({ stsBaseUrl })),
      /*@__PURE__*/ Effect.mapError(
        () => new ConfigError({ message: "LIMRUN_STS_BASE_URL could not be read" }),
      ),
    ),
  );
