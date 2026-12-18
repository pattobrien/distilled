import { type Checked, ConfigError } from "@distilled.cloud/core/config";
import {
  fromSocket,
  ProtocolViolation,
  type Transport,
  TransportClosed,
} from "@distilled.cloud/core/jsonrpc-peer";
import { InvalidInput, originFromConfig } from "@distilled.cloud/core/protocol-http";
import { REDACTED } from "@distilled.cloud/core/sensitive";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Formatter from "effect/Formatter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { RexErrorResponse, RexEventsDropped, RexHandshakeFailed } from "./errors.ts";

export const API_REVISION = 48;
export const CONTROL_PATH = "/api/control";
export const CONTROL_SUBPROTOCOL = "rex.control.v1";

const MAX_HELLO_BYTES = 512;
export const DEFAULT_MAX_BUFFERED_EVENTS = 4096;

export interface ClientInfo {
  readonly kind?: "app" | "cli" | "agent" | "other";
  readonly platform?: "macos" | "ios" | "linux" | "windows" | "freebsd" | "web" | "other";
  readonly name?: string;
  readonly version?: string;
  readonly label?: string;
}

export interface ConnectOptions {
  readonly client?: ClientInfo;
  readonly apiRevision?: number;
  readonly apiMinRevision?: number;
  readonly reconnectToken?: Redacted.Redacted<string>;
  readonly handshakeTimeout?: Duration.Input;
  readonly maxBufferedEvents?: number;
}

export type SocketConfig = { readonly socketPath: string } & ConnectOptions;
export type UrlConfig = { readonly url: string } & ConnectOptions;
export type Config = SocketConfig | UrlConfig;

export interface Carrier {
  readonly carrier: string;
  readonly port: number;
  readonly alpn: ReadonlyArray<string>;
}

export interface Welcome {
  readonly protocol: string;
  readonly clientId: string | undefined;
  readonly reconnectToken: Redacted.Redacted<string> | undefined;
  readonly resumed: boolean;
  readonly maxMessageBytes: number;
  readonly features: ReadonlyArray<string>;
  readonly carriers: ReadonlyArray<Carrier>;
  readonly apiRevision: number;
  readonly apiServerRevision: number;
  readonly apiMinRevision: number;
}

export interface RawEvent {
  readonly seq: number;
  readonly payload: unknown;
}

export interface RawResponse {
  readonly seq: number;
  readonly payload: unknown;
}

export type RequestError = RexErrorResponse | ProtocolViolation | TransportClosed | InvalidInput;

export type ConnectError = TransportClosed | ProtocolViolation | RexHandshakeFailed | ConfigError;

export type EventStreamError = TransportClosed | RexEventsDropped;

export interface Connection {
  readonly welcome: Welcome;
  readonly request: (method: string, payload: unknown) => Effect.Effect<RawResponse, RequestError>;
  readonly rawEvents: Effect.Effect<Stream.Stream<RawEvent, EventStreamError>, never, Scope.Scope>;
  readonly closed: Effect.Effect<TransportClosed>;
}

export class RexConnection
  extends /*@__PURE__*/ Context.Service<RexConnection, Connection>()(
    "@distilled.cloud/rex/RexConnection",
  ) {}

interface SeqCell {
  seq: number;
}

const ResponseSeq = /*@__PURE__*/ Context.Reference<SeqCell | undefined>(
  "@distilled.cloud/rex/ResponseSeq",
  { defaultValue: () => undefined },
);

export const recordResponseSeq = (seq: number): Effect.Effect<void> =>
  Effect.map(Effect.service(ResponseSeq), (cell) => {
    if (cell !== undefined) cell.seq = seq;
  });

export const withResponseSeq = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<{ readonly result: A; readonly seq: number }, E, R> =>
  Effect.suspend(() => {
    const cell: SeqCell = { seq: 0 };
    return Effect.map(Effect.provideService(effect, ResponseSeq, cell), (result) => ({
      result,
      seq: cell.seq,
    }));
  });

export const rawEvents: Effect.Effect<
  Stream.Stream<RawEvent, EventStreamError>,
  never,
  RexConnection | Scope.Scope
> = /*@__PURE__*/ Effect.flatMap(
  Effect.service(RexConnection),
  (connection) => connection.rawEvents,
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const parse = (text: string): { readonly json: unknown } | undefined => {
  try {
    return { json: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

const stringify = (value: unknown): string | { readonly reason: string } => {
  try {
    const text: string | undefined = JSON.stringify(value);
    return text ?? { reason: "JSON has no value for it" };
  } catch (cause) {
    return { reason: Formatter.format(cause) };
  }
};

const encoder = /*@__PURE__*/ new TextEncoder();

const byteLength = (text: string, limit: number): number =>
  text.length * 3 > limit ? encoder.encode(text).length : text.length;

const checkOptions = (options: ConnectOptions): ConfigError | undefined => {
  const max = options.apiRevision ?? API_REVISION;
  const min = options.apiMinRevision ?? max;
  if (!isRevision(max)) {
    return new ConfigError({ message: `apiRevision must be a whole number, got ${String(max)}` });
  }
  if (!isRevision(min)) {
    return new ConfigError({
      message: `apiMinRevision must be a whole number, got ${String(min)}`,
    });
  }
  if (min > max) {
    return new ConfigError({
      message: `apiMinRevision ${min} is above apiRevision ${max}`,
    });
  }
  const buffered = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
  if (!Number.isSafeInteger(buffered) || buffered < 1) {
    return new ConfigError({
      message: `maxBufferedEvents must be a whole number of at least 1, got ${String(buffered)}`,
    });
  }
  return undefined;
};

const isSocketPath = (path: string): boolean =>
  path.startsWith("/") || /^\\\\[.?]\\pipe\\./i.test(path);

export function check(config: SocketConfig): Effect.Effect<Checked<SocketConfig>, ConfigError>;
export function check(config: UrlConfig): Effect.Effect<Checked<UrlConfig>, ConfigError>;
export function check(config: Config): Effect.Effect<Checked<Config>, ConfigError>;
export function check(config: Config): Effect.Effect<Checked<Config>, ConfigError> {
  const options = checkOptions(config);
  if (options !== undefined) return Effect.fail(options);
  if ("socketPath" in config) {
    return isSocketPath(config.socketPath)
      ? Effect.succeed(config as Checked<Config>)
      : Effect.fail(
          new ConfigError({
            message: `Rex socket path ${JSON.stringify(String(config.socketPath))} is neither an absolute path nor a Windows named pipe`,
          }),
        );
  }
  const origin = originFromConfig("Rex URL", config.url);
  return typeof origin === "string"
    ? Effect.succeed({ ...config, url: origin } as Checked<Config>)
    : Effect.fail(origin);
}

export interface OpenWebSocketOptions {
  readonly path: string;
  readonly protocols: ReadonlyArray<string>;
  readonly openTimeout?: Duration.Input;
}

export const openWebSocket = (
  config: Checked<UrlConfig>,
  options: OpenWebSocketOptions,
): Effect.Effect<Socket.Socket, never, Socket.WebSocketConstructor> =>
  Socket.fromWebSocket(
    Effect.acquireRelease(
      Socket.WebSocketConstructor.use((makeWebSocket) =>
        Effect.try({
          try: () =>
            makeWebSocket(`${config.url.replace(/^http/, "ws")}${options.path}`, [
              ...options.protocols,
            ]),
          catch: (cause) =>
            new Socket.SocketError({
              reason: new Socket.SocketOpenError({ kind: "Unknown", cause }),
            }),
        }),
      ),
      (ws) => Effect.sync(() => ws.close(1000)),
    ),
    { openTimeout: options.openTimeout ?? "10 seconds", disableReconnects: true },
  );

interface CloseFrame {
  readonly code: number;
  readonly reason: string | undefined;
}

const closeFrameOf = (closed: TransportClosed): CloseFrame | undefined => {
  const cause = closed.cause;
  if (!Socket.isSocketError(cause) || cause.reason._tag !== "SocketCloseError") return undefined;
  return { code: cause.reason.code, reason: cause.reason.closeReason };
};

const describeClose = ({ code, reason }: CloseFrame): string =>
  reason === undefined || reason === "" ? `${code}` : `${code} ${reason}`;

const closureOf = (cause: Cause.Cause<TransportClosed | ProtocolViolation>): TransportClosed => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (error instanceof ProtocolViolation) {
    return new TransportClosed({
      message: `the server broke the protocol: ${error.message}`,
      cause: error,
    });
  }
  if (error !== undefined) {
    const frame = closeFrameOf(error);
    if (frame !== undefined) {
      return new TransportClosed({
        message: `the server closed the connection (${describeClose(frame)})`,
        cause: error.cause,
      });
    }
    return Socket.isSocketError(error.cause)
      ? new TransportClosed({
          message: `the socket failed: ${error.cause.message}`,
          cause: error.cause,
        })
      : error;
  }
  return new TransportClosed({
    message: Cause.hasInterruptsOnly(cause)
      ? "the connection was closed"
      : `the connection failed: ${Formatter.format(Cause.squash(cause))}`,
    cause,
  });
};

const violation = (message: string, received: unknown): ProtocolViolation =>
  new ProtocolViolation({ reason: "InvalidMessage", message, received });

const stringsOf = (value: unknown): ReadonlyArray<string> | undefined =>
  value === undefined || value === null
    ? []
    : Array.isArray(value) && value.every((item) => typeof item === "string")
      ? value
      : undefined;

const carriersOf = (value: unknown): ReadonlyArray<Carrier> | undefined => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const carriers: Array<Carrier> = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.carrier !== "string" || typeof item.port !== "number") {
      return undefined;
    }
    const alpn = stringsOf(item.alpn);
    if (alpn === undefined) return undefined;
    carriers.push({ carrier: item.carrier, port: item.port, alpn });
  }
  return carriers;
};

const revisionOf = (value: unknown): number | undefined =>
  value === undefined ? 0 : isRevision(value) ? value : undefined;

const withoutToken = (message: Record<string, unknown>): Record<string, unknown> =>
  isRecord(message.client) && "reconnect_token" in message.client
    ? { ...message, client: { ...message.client, reconnect_token: REDACTED } }
    : message;

const envelopeOf = (message: Record<string, unknown>): Record<string, unknown> => ({
  type: message.type,
  id: message.id,
  seq: message.seq,
});

const welcomeOf = (
  message: Record<string, unknown>,
  min: number,
  max: number,
): Welcome | ProtocolViolation => {
  const received = withoutToken(message);
  if (message.type !== "welcome") {
    return violation(
      `the server's first message is a ${JSON.stringify(String(message.type))}, not a welcome`,
      received,
    );
  }
  if (message.protocol !== CONTROL_SUBPROTOCOL) {
    return violation(
      `the welcome names the protocol ${JSON.stringify(String(message.protocol))}, not ${CONTROL_SUBPROTOCOL}`,
      received,
    );
  }
  const limits = message.limits;
  if (
    !isRecord(limits) ||
    typeof limits.max_message_bytes !== "number" ||
    !Number.isSafeInteger(limits.max_message_bytes) ||
    limits.max_message_bytes <= 0
  ) {
    return violation("the welcome has no limits.max_message_bytes", received);
  }
  const apiRevision = revisionOf(message.api_revision);
  const apiServerRevision = revisionOf(message.api_server_revision);
  const apiMinRevision = revisionOf(message.api_min_revision);
  if (
    apiRevision === undefined ||
    apiServerRevision === undefined ||
    apiMinRevision === undefined
  ) {
    return violation("the welcome's API revisions are not whole numbers", received);
  }
  if (apiRevision < min || apiRevision > max) {
    return violation(
      `the server chose API revision ${apiRevision}, outside the ${min} to ${max} this client asked for`,
      received,
    );
  }
  const features = stringsOf(message.features);
  if (features === undefined) return violation("the welcome's features are not strings", received);
  const carriers = carriersOf(message.carriers);
  if (carriers === undefined) return violation("the welcome's carriers are malformed", received);
  const client = message.client;
  if (client !== undefined && client !== null) {
    if (
      !isRecord(client) ||
      typeof client.id !== "string" ||
      typeof client.reconnect_token !== "string" ||
      (client.resumed !== undefined && typeof client.resumed !== "boolean")
    ) {
      return violation("the welcome's client is malformed", received);
    }
  }
  return {
    protocol: CONTROL_SUBPROTOCOL,
    clientId: isRecord(client) && typeof client.id === "string" ? client.id : undefined,
    reconnectToken:
      isRecord(client) && typeof client.reconnect_token === "string"
        ? Redacted.make(client.reconnect_token)
        : undefined,
    resumed: isRecord(client) && client.resumed === true,
    maxMessageBytes: limits.max_message_bytes,
    features,
    carriers,
    apiRevision,
    apiServerRevision,
    apiMinRevision,
  };
};

const errorResponseOf = (value: unknown): RexErrorResponse | undefined =>
  isRecord(value) &&
  typeof value.code === "string" &&
  typeof value.message === "string" &&
  typeof value.status === "number"
    ? new RexErrorResponse({ code: value.code, message: value.message, status: value.status })
    : undefined;

const helloOf = (options: ConnectOptions, min: number, max: number): string | ConfigError => {
  const hello = {
    type: "hello",
    api_revision: max,
    api_min_revision: min,
    ...(options.reconnectToken === undefined
      ? {}
      : { reconnect_token: Redacted.value(options.reconnectToken) }),
    ...(options.client === undefined ? {} : { client: options.client }),
  };
  const text = stringify(hello);
  if (typeof text !== "string") {
    return new ConfigError({ message: `the hello cannot be sent: ${text.reason}` });
  }
  const bytes = encoder.encode(`${text}\n`).length;
  return bytes < MAX_HELLO_BYTES
    ? text
    : new ConfigError({
        message: `the hello is ${bytes} bytes; Rex asks for less than ${MAX_HELLO_BYTES}, so shorten the client info`,
      });
};

export const connect = (
  transport: Transport,
  options: ConnectOptions = {},
): Effect.Effect<Connection, ConnectError, Scope.Scope> =>
  Effect.gen(function* () {
    const invalid = checkOptions(options);
    if (invalid !== undefined) return yield* invalid;
    const max = options.apiRevision ?? API_REVISION;
    const min = options.apiMinRevision ?? max;
    const hello = helloOf(options, min, max);
    if (typeof hello !== "string") return yield* hello;

    const outbox = yield* Queue.make<string, Cause.Done>();
    const welcomed = Deferred.makeUnsafe<Welcome, ConnectError>();
    const closed = Deferred.makeUnsafe<TransportClosed>();
    const waiting = new Map<string, Deferred.Deferred<RawResponse, RequestError>>();
    const capacity = options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS;
    const subscribers = new Set<Queue.Queue<RawEvent, EventStreamError | Cause.Done>>();
    let welcome: Welcome | undefined;
    let closure: TransportClosed | undefined;
    let scopeClosed = false;
    let lastId = 0;

    const endSubscriber = (queue: Queue.Queue<RawEvent, EventStreamError | Cause.Done>): void => {
      if (scopeClosed || closure === undefined) Queue.endUnsafe(queue);
      else Queue.failCauseUnsafe(queue, Cause.fail(closure));
    };

    const shutdown = (reason: TransportClosed, byScope = false): Effect.Effect<void> =>
      Effect.sync(() => {
        if (closure !== undefined) return;
        closure = reason;
        scopeClosed = byScope;
        for (const deferred of waiting.values()) Deferred.doneUnsafe(deferred, Exit.fail(reason));
        waiting.clear();
        for (const queue of subscribers) endSubscriber(queue);
        subscribers.clear();
        Queue.endUnsafe(outbox);
        const frame = closeFrameOf(reason);
        Deferred.doneUnsafe(
          welcomed,
          Exit.fail(
            reason.cause instanceof ProtocolViolation
              ? reason.cause
              : frame !== undefined
                ? new RexHandshakeFailed({
                    message: `the server closed the connection before its welcome (${describeClose(frame)})`,
                    closeCode: frame.code,
                    ...(frame.reason === undefined ? {} : { closeReason: frame.reason }),
                  })
                : reason,
          ),
        );
        Deferred.doneUnsafe(closed, Exit.succeed(reason));
      });

    const settle = (message: Record<string, unknown>): Effect.Effect<void, ProtocolViolation> => {
      if (typeof message.id !== "string") {
        return Effect.fail(violation("a response without a string id", envelopeOf(message)));
      }
      const deferred = waiting.get(message.id);
      if (deferred === undefined) return Effect.void;
      waiting.delete(message.id);
      if (typeof message.seq !== "number" || !Number.isSafeInteger(message.seq)) {
        Deferred.doneUnsafe(
          deferred,
          Exit.fail(violation("a response without a seq", envelopeOf(message))),
        );
        return Effect.void;
      }
      if (message.error !== undefined && message.error !== null) {
        const error = errorResponseOf(message.error);
        Deferred.doneUnsafe(
          deferred,
          Exit.fail(error ?? violation("the response's error is malformed", message.error)),
        );
        return Effect.void;
      }
      Deferred.doneUnsafe(deferred, Exit.succeed({ seq: message.seq, payload: message.payload }));
      return Effect.void;
    };

    const publish = (message: Record<string, unknown>): Effect.Effect<void, ProtocolViolation> => {
      if (typeof message.seq !== "number" || !Number.isSafeInteger(message.seq)) {
        return Effect.fail(violation("an event without a seq", envelopeOf(message)));
      }
      const seq = message.seq;
      const event: RawEvent = { seq, payload: message.payload };
      for (const queue of subscribers) {
        if (Queue.offerUnsafe(queue, event)) continue;
        subscribers.delete(queue);
        Queue.failCauseUnsafe(
          queue,
          Cause.fail(
            new RexEventsDropped({
              message: `the subscriber fell ${capacity} events behind, so event ${seq} and every later one were dropped`,
              seq,
              capacity,
            }),
          ),
        );
      }
      return Effect.void;
    };

    const receive = (text: string): Effect.Effect<void, ProtocolViolation> => {
      if (closure !== undefined) return Effect.void;
      const parsed = parse(text);
      if (parsed === undefined) {
        return Effect.fail(
          new ProtocolViolation({
            reason: "ParseError",
            message: "the server sent a message that is not JSON",
            received: REDACTED,
          }),
        );
      }
      const message = parsed.json;
      if (!isRecord(message) || typeof message.type !== "string") {
        return Effect.fail(violation("the server sent a message without a type", REDACTED));
      }
      if (welcome === undefined) {
        const greeted = welcomeOf(message, min, max);
        if (greeted instanceof ProtocolViolation) return Effect.fail(greeted);
        welcome = greeted;
        Deferred.doneUnsafe(welcomed, Exit.succeed(greeted));
        return Effect.void;
      }
      switch (message.type) {
        case "response":
          return settle(message);
        case "event":
          return publish(message);
        default:
          return Effect.void;
      }
    };

    const request: Connection["request"] = (method, payload) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          if (closure !== undefined) return Effect.fail(closure);
          const id = String(++lastId);
          const text = stringify({
            type: "request",
            id,
            method,
            ...(payload === undefined ? {} : { payload }),
          });
          if (typeof text !== "string") {
            return Effect.fail(
              new InvalidInput({
                member: "input",
                message: `The input cannot be sent: ${text.reason}`,
              }),
            );
          }
          const limit = welcome?.maxMessageBytes ?? Number.MAX_SAFE_INTEGER;
          const bytes = byteLength(`${text}\n`, limit);
          if (bytes > limit) {
            return Effect.fail(
              new InvalidInput({
                member: "input",
                message: `The request is ${bytes} bytes as sent, over the server's limit of ${limit}`,
              }),
            );
          }
          const deferred = Deferred.makeUnsafe<RawResponse, RequestError>();
          waiting.set(id, deferred);
          Queue.offerUnsafe(outbox, text);
          return Effect.onInterrupt(restore(Deferred.await(deferred)), () =>
            Effect.sync(() => {
              waiting.delete(id);
            }),
          );
        }),
      );

    const subscribe: Connection["rawEvents"] = Effect.map(
      Effect.acquireRelease(
        Queue.make<RawEvent, EventStreamError | Cause.Done>({ capacity, strategy: "dropping" }),
        (queue) =>
          Effect.sync(() => {
            subscribers.delete(queue);
            Queue.endUnsafe(queue);
          }),
      ),
      (queue) => {
        if (closure === undefined) subscribers.add(queue);
        else endSubscriber(queue);
        return Stream.fromQueue(queue);
      },
    );

    Queue.offerUnsafe(outbox, hello);

    const writer = yield* Effect.forkScoped(
      Effect.matchCauseEffect(
        Effect.suspend(() => transport.send(Stream.fromQueue(outbox))),
        {
          onSuccess: () => Effect.void,
          onFailure: (cause) => shutdown(closureOf(cause)),
        },
      ),
    );
    const reader = yield* Effect.forkScoped(
      Effect.matchCauseEffect(
        Effect.suspend(() => Stream.runForEach(transport.incoming, receive)),
        {
          onSuccess: () =>
            shutdown(new TransportClosed({ message: "the server closed the connection" })),
          onFailure: (cause) => shutdown(closureOf(cause)),
        },
      ),
    );
    yield* Effect.addFinalizer(() =>
      Effect.andThen(
        shutdown(new TransportClosed({ message: "the connection was closed" }), true),
        Effect.timeoutOption(Fiber.await(writer), "1 second"),
      ),
    );

    const greeted = yield* Deferred.await(welcomed).pipe(
      Effect.timeoutOrElse({
        duration: options.handshakeTimeout ?? "10 seconds",
        orElse: () =>
          Effect.fail(new RexHandshakeFailed({ message: "the server sent no welcome in time" })),
      }),
      Effect.tapError(() =>
        Effect.andThen(
          shutdown(new TransportClosed({ message: "the handshake failed" })),
          Fiber.interrupt(reader),
        ),
      ),
    );

    return {
      welcome: greeted,
      request,
      rawEvents: subscribe,
      closed: Deferred.await(closed),
    } satisfies Connection;
  });

export const layer = (
  config: UrlConfig,
): Layer.Layer<RexConnection, ConnectError, Socket.WebSocketConstructor> =>
  Layer.effect(
    RexConnection,
    Effect.gen(function* () {
      const checked = yield* check(config);
      const socket = yield* openWebSocket(checked, {
        path: CONTROL_PATH,
        protocols: [CONTROL_SUBPROTOCOL],
      });
      return yield* connect(fromSocket(socket), checked);
    }),
  );
