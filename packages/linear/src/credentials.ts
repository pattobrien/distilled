/**
 * Linear credentials -- hand-written.
 *
 * Linear's public API is a single GraphQL endpoint. Its two kinds of token
 * share the `Authorization` header but not its format:
 *
 *   * personal API keys  -> `Authorization: <key>`
 *   * OAuth access tokens -> `Authorization: Bearer <token>`
 */

import * as EffectConfig from "@distilled.cloud/core/config";
import { ConfigError } from "@distilled.cloud/core/errors";
import { GraphQLTransportError } from "@distilled.cloud/core/graphql";
import * as Send from "@distilled.cloud/core/send";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** Default Linear API host. The endpoint path is `/graphql`. */
export const DEFAULT_API_BASE_URL = "https://api.linear.app";

/**
 * Which `Authorization` format carries the token.
 *
 * - `"apiKey"` -- a personal API key from Settings -> Security & access, sent
 *   bare
 * - `"oauth"` -- an OAuth 2.0 access token, sent as `Bearer <token>`
 */
export type TokenKind = "apiKey" | "oauth";

export interface Config {
  readonly token: Redacted.Redacted<string>;
  readonly tokenKind: TokenKind;
  readonly apiBaseUrl: string;
  /** Drops a token Linear answered 401 to, so the next request gets a new one. */
  readonly renew?: Effect.Effect<void> | undefined;
}

/** Build a {@link Config} from a redacted token, filling in the defaults. */
export const toConfig = (config: {
  readonly token: Redacted.Redacted<string>;
  readonly tokenKind?: TokenKind | undefined;
  readonly apiBaseUrl?: string | undefined;
}): Config => ({
  token: config.token,
  tokenKind: config.tokenKind ?? "apiKey",
  apiBaseUrl: config.apiBaseUrl ?? DEFAULT_API_BASE_URL,
});

export class Credentials
  extends /*@__PURE__*/ Context.Service<
    Credentials,
    Effect.Effect<Config, GraphQLTransportError>
  >()("LinearCredentials") {}

/** Build {@link Credentials} from an explicit token. */
export const CredentialsFromToken = (config: {
  readonly token: Redacted.Redacted<string>;
  /** Defaults to `"apiKey"` (the bare `Authorization` header). */
  readonly tokenKind?: TokenKind | undefined;
  readonly apiBaseUrl?: string | undefined;
}): Layer.Layer<Credentials> => Layer.succeed(Credentials, Effect.succeed(toConfig(config)));

const TokenResponse = Schema.Struct({ access_token: Schema.String, expires_in: Schema.Number });

const decodeToken = Schema.decodeUnknownEffect(Schema.fromJsonString(TokenResponse));

const refused = (
  request: HttpClientRequest.HttpClientRequest,
  { status, headers }: HttpClientResponse.HttpClientResponse,
) => {
  const response: HttpClientResponse.HttpClientResponse = Object.create(
    HttpClientResponse.fromWeb(request, new Response(null)),
    { status: { value: status, enumerable: true }, headers: { value: headers, enumerable: true } },
  );
  return new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({
      request,
      response,
      description: "non 2xx status code",
    }),
  });
};

const renewalMargin = Duration.days(1);

/**
 * Build {@link Credentials} that act as an OAuth application, minting an
 * app-actor token with Linear's `client_credentials` grant. The application
 * must have client credentials turned on.
 *
 * The token is minted on first use, reused until a day before it expires,
 * and minted again after Linear answers 401. A failed mint fails the call
 * with `GraphQLTransportError`.
 */
export const CredentialsFromClientCredentials = (config: {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
  readonly scopes: ReadonlyArray<string>;
  readonly apiBaseUrl?: string | undefined;
}): Layer.Layer<Credentials, never, HttpClient.HttpClient> =>
  Layer.effect(
    Credentials,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const apiBaseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
      const held = yield* Ref.make(
        Option.none<{ readonly token: Redacted.Redacted<string>; readonly until: number }>(),
      );
      const lock = yield* Semaphore.make(1);
      const renew = Ref.set(held, Option.none());
      const endpoint = HttpClientRequest.post(`${apiBaseUrl.replace(/\/$/, "")}/oauth/token`);
      const request = endpoint.pipe(
        HttpClientRequest.basicAuth(config.clientId, Redacted.value(config.clientSecret)),
        HttpClientRequest.bodyUrlParams({
          grant_type: "client_credentials",
          scope: config.scopes.join(","),
        }),
      );
      const mint = Effect.context<never>().pipe(
        Effect.flatMap((context) =>
          Send.send(
            Context.add(
              Context.pick(FetchHttpClient.RequestInit)(context),
              HttpClient.HttpClient,
              http,
            ),
            http,
            request,
          ),
        ),
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? Effect.succeed(response)
            : Effect.fail(refused(endpoint, response)),
        ),
        Effect.flatMap((response) => response.text),
        Effect.mapError(
          (cause) =>
            new GraphQLTransportError({
              message: "Linear refused the client-credentials token request",
              cause,
            }),
        ),
        Effect.flatMap((text) =>
          Effect.mapError(
            decodeToken(text),
            () =>
              new GraphQLTransportError({
                message: "Linear sent a client-credentials token response that is not valid",
              }),
          ),
        ),
      );
      const current = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const found = yield* Ref.get(held);
        if (Option.isSome(found) && found.value.until > now) return found.value.token;
        const minted = yield* mint;
        const token = Redacted.make(minted.access_token);
        const until = now + minted.expires_in * 1000 - Duration.toMillis(renewalMargin);
        yield* Ref.set(held, Option.some({ token, until }));
        return token;
      }).pipe(lock.withPermits(1));
      return current.pipe(
        Effect.map((token): Config => ({ token, tokenKind: "oauth", apiBaseUrl, renew })),
      );
    }),
  );

const envConfig = /*@__PURE__*/ EffectConfig.all({
  apiKey: /*@__PURE__*/ EffectConfig.option(/*@__PURE__*/ EffectConfig.String("LINEAR_API_KEY")),
  accessToken: /*@__PURE__*/ EffectConfig.option(
    /*@__PURE__*/ EffectConfig.String("LINEAR_ACCESS_TOKEN"),
  ),
  apiBaseUrl: /*@__PURE__*/ EffectConfig.String("LINEAR_API_URL").pipe(
    /*@__PURE__*/ EffectConfig.withDefault(DEFAULT_API_BASE_URL),
  ),
});

const MISSING_TOKEN = "LINEAR_API_KEY (or LINEAR_ACCESS_TOKEN) environment variable is required";

/**
 * Build {@link Credentials} from environment variables.
 *
 * - `LINEAR_API_KEY` -- a personal API key, sent as `Authorization: <key>`.
 * - `LINEAR_ACCESS_TOKEN` -- an OAuth access token, sent as
 *   `Authorization: Bearer <token>`.
 * - `LINEAR_API_URL` (optional) -- override the host. Defaults to
 *   `https://api.linear.app`.
 *
 * The API key wins when both are set.
 *
 * Its configuration is read and checked once, when the layer is built: a
 * problem there fails the layer with `ConfigError`.
 */
export const CredentialsFromEnv: Layer.Layer<Credentials, ConfigError> = /*@__PURE__*/ Layer.effect(
  Credentials,
  /*@__PURE__*/ Effect.map(
    /*@__PURE__*/ Effect.gen(function* () {
      const config = yield* envConfig.pipe(
        Effect.mapError(() => new ConfigError({ message: MISSING_TOKEN })),
      );

      const set = (value: Option.Option<string>) =>
        Option.getOrUndefined(Option.filter(value, (s) => s.length > 0));
      const apiKey = set(config.apiKey);
      const token = apiKey ?? set(config.accessToken);

      if (!token) {
        return yield* new ConfigError({ message: MISSING_TOKEN });
      }

      return {
        token: Redacted.make(token),
        tokenKind: apiKey !== undefined ? "apiKey" : "oauth",
        apiBaseUrl: config.apiBaseUrl,
      } satisfies Config;
    }),
    (config) => Effect.succeed(config),
  ),
);
