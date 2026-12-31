/**
 * A client's connection to an agent whose protocol version is not known yet --
 * hand-written. Each client module's `version` says what to do if the agent
 * speaks that one, so an import loads the versions the caller speaks.
 *
 *   negotiate({
 *     socket,
 *     versions: [
 *       V2.version({ initialize: { info }, onRequestPermission, onSessionUpdate }),
 *       V1.version({ initialize: { clientInfo: info }, onRequestPermission, onSessionUpdate }),
 *     ],
 *   })
 */

import type * as Duplex from "@distilled.cloud/core/duplex";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import {
  type AnyHandlers,
  bindingsOf,
  openHeld,
  type OpenOptions,
  type Side,
} from "./connection.ts";
import {
  type AcpConnectionError,
  type AcpParseError,
  AcpRequestFailed,
  AcpVersionNotSupported,
} from "./errors.ts";
import { AcpConnection, type AcpWireError } from "./protocol.ts";

/** What an agent and a client agreed on. */
export interface Agreed<N extends number, A> {
  readonly protocolVersion: N;
  /** The agent's answer to `initialize`, in the shape of this version. */
  readonly initialized: A;
}

/** A protocol version this client speaks; a client module's `version` makes one. */
export interface Version<Out, E, R> {
  readonly protocolVersion: number;
  readonly initialize: (connection: Duplex.Connection<AcpWireError>) => Effect.Effect<Out, E>;
  readonly bindings: (connection: Duplex.Connection<AcpWireError>) => Duplex.Bindings<R>;
}

export const versionOf = <N extends number, A, E, R>(
  protocolVersion: N,
  side: Side<AcpConnection>,
  initialize: Effect.Effect<A, E, AcpConnection>,
  handlers: AnyHandlers<R>,
): Version<Agreed<N, A>, E, Exclude<R, AcpConnection>> => ({
  protocolVersion,
  initialize: (connection) =>
    initialize.pipe(
      Effect.provideService(AcpConnection, connection),
      Effect.map((initialized) => ({ protocolVersion, initialized })),
    ),
  bindings: (connection) => bindingsOf(side, handlers, connection),
});

type AnyVersion = Version<any, any, any>;

export interface NegotiateOptions<
  Versions extends readonly [AnyVersion, ...AnyVersion[]],
> extends OpenOptions {
  /** The versions this client speaks, in any order. It asks for the highest. */
  readonly versions: Versions;
  /**
   * How long the agent has to answer `initialize`. What it asks before that
   * waits, so an agent that asks first and answers later never would.
   * @default "1 minute"
   */
  readonly timeout?: Duration.Input;
}

/** The connection, and what was agreed on: check `protocolVersion` to narrow it. */
export type Negotiated<V extends AnyVersion> =
  V extends Version<infer Out, any, any>
    ? Out & { readonly connection: Duplex.Connection<AcpWireError> }
    : never;

export type NegotiateError<V extends AnyVersion> =
  | (V extends Version<any, infer E, any> ? E : never)
  | AcpConnectionError
  | AcpParseError
  | AcpRequestFailed
  | AcpVersionNotSupported;

type Requirements<V extends AnyVersion> = V extends Version<any, any, infer R> ? R : never;

/**
 * Opens a connection in the ambient scope, sends `initialize`, and binds the
 * handlers of the version the agent answers with. What the agent sends before
 * that waits for them. If it fails, the connection is closed.
 *
 * The agent reads the `initialize` of the highest version. One that only
 * speaks a lower version skips what it does not know there, such as v2's
 * `capabilities`, and takes it as not supported.
 */
export const negotiate = <const Versions extends readonly [AnyVersion, ...AnyVersion[]]>({
  versions,
  timeout = "1 minute",
  ...options
}: NegotiateOptions<Versions>): Effect.Effect<
  Negotiated<Versions[number]>,
  NegotiateError<Versions[number]>,
  Scope.Scope | Requirements<Versions[number]>
> =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    return yield* Effect.gen(function* () {
      const connection = yield* Scope.provide(openHeld("agent", options), scope);
      const highest = versions.reduce((a, b) => (b.protocolVersion > a.protocolVersion ? b : a));
      const replied = yield* Deferred.make<Reply>();
      const asked = yield* highest
        .initialize({
          ...connection,
          request: (type, payload) =>
            Effect.tap(connection.request(type, payload), (reply) =>
              Deferred.succeed(replied, reply),
            ),
        })
        .pipe(
          Effect.exit,
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () =>
              Effect.fail(
                new AcpRequestFailed({
                  method: "initialize",
                  message: "the agent did not answer in time",
                  body: null,
                }),
              ),
          }),
        );
      if (!(yield* Deferred.isDone(replied))) return yield* asked;
      const reply = yield* Deferred.await(replied);
      if (reply._tag === "Failure") return yield* asked;
      const answered = Predicate.hasProperty(reply.value, "protocolVersion")
        ? reply.value.protocolVersion
        : undefined;
      if (typeof answered !== "number") {
        return yield* Effect.fail(
          connection.invalid({
            type: "initialize",
            body: reply.value,
            cause: "no protocolVersion",
          }),
        );
      }
      const version = versions.find(({ protocolVersion }) => protocolVersion === answered);
      if (version === undefined) {
        return yield* new AcpVersionNotSupported({
          message: `the agent speaks version ${answered} of ACP, which this client does not`,
          answered,
          supported: versions.map(({ protocolVersion }) => protocolVersion),
        });
      }
      const agreed =
        version === highest
          ? yield* asked
          : yield* version.initialize({ ...connection, request: () => Effect.succeed(reply) });
      yield* connection.handle(version.bindings(connection));
      return { ...agreed, connection };
    }).pipe(Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))));
  });

type Reply = Effect.Success<ReturnType<Duplex.Connection<AcpWireError>["request"]>>;
