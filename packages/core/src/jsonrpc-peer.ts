/**
 * A JSON-RPC 2.0 peer: both sides of one connection, over a transport it is
 * handed. It sends requests and notifications, answers the other side's
 * requests, and never starts a process or opens a connection itself.
 *
 * One message is one JSON object. A JSON array (a batch) is refused. Request
 * ids are strings or integers. Nothing here names a method: the method that
 * cancels a request, and the error a cancelled request answers with, are
 * {@link Cancellation} options. `core/jsonrpc` types the methods on top.
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Category from "./category.ts";
import { type InvalidInput, unsendable } from "./protocol-http.ts";
import * as Schema from "./schema-lite-typed.ts";

//#region Wire

export type RequestId = string | number;

export interface ErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

/** The codes JSON-RPC 2.0 itself defines. */
export const ErrorCode = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

/** The connection ended: the peer closed it, the transport failed, or its scope closed. */
export class TransportClosed
  extends /*@__PURE__*/ Schema.TaggedError<TransportClosed>()("JsonRpcTransportClosed", {
    message: Schema.String,
    cause: /*@__PURE__*/ Schema.optional(Schema.Unknown),
  }).pipe(Category.withNetworkError) {}

/** The peer answered a request with an error. */
export class ErrorResponse
  extends /*@__PURE__*/ Schema.TaggedError<ErrorResponse>()("JsonRpcErrorResponse", {
    code: Schema.Number,
    message: Schema.String,
    data: /*@__PURE__*/ Schema.optional(Schema.Unknown),
  }) {}

/**
 * A message that is not JSON-RPC 2.0: `ParseError` (not JSON), `Batch` (a
 * JSON array), `InvalidMessage` (no request, notification or response),
 * `InvalidParams` (a notification's params do not match its schema), and
 * `Rejected` (the peer refused a message this side sent, with a null id).
 */
export class ProtocolViolation
  extends /*@__PURE__*/ Schema.TaggedError<ProtocolViolation>()("JsonRpcProtocolViolation", {
    reason: /*@__PURE__*/ Schema.Literals([
      "ParseError",
      "Batch",
      "InvalidMessage",
      "InvalidParams",
      "Rejected",
    ]),
    message: Schema.String,
    received: /*@__PURE__*/ Schema.optional(Schema.Unknown),
  }).pipe(Category.withParseError) {}

/** A handler failed with something that is no JSON-RPC error; the peer is told `InternalError`. */
export class HandlerDefect
  extends /*@__PURE__*/ Schema.TaggedError<HandlerDefect>()("JsonRpcHandlerDefect", {
    method: Schema.String,
    message: Schema.String,
    cause: Schema.Unknown,
  }) {}

export const methodNotFound = (method: string): ErrorResponse =>
  new ErrorResponse({ code: ErrorCode.MethodNotFound, message: `Method not found: ${method}` });

//#endregion

//#region Transport

/** One message per element, without its framing. */
export interface Transport {
  /** Ends, or fails, when the peer or the transport closes. */
  readonly incoming: Stream.Stream<string, TransportClosed>;
  /** Writes every message of `outgoing` in order, and closes the write side when it ends. */
  readonly send: (outgoing: Stream.Stream<string>) => Effect.Effect<void, TransportClosed>;
}

const encoder = /*@__PURE__*/ new TextEncoder();

const nonEmpty = (line: string): boolean => line.trim().length > 0;

const lines = <E>(bytes: Stream.Stream<Uint8Array, E>): Stream.Stream<string, E> =>
  bytes.pipe(Stream.decodeText(), Stream.splitLines, Stream.filter(nonEmpty));

const closedBy =
  (message: string) =>
  (cause: unknown): TransportClosed =>
    new TransportClosed({ message, cause });

/**
 * Newline-delimited JSON over a byte stream and a byte sink: the stdio of a
 * process the caller started, this process's own (`effect/Stdio`), or Node
 * streams through `NodeStream.fromReadable` and `NodeSink.fromWritable`.
 */
export const fromStreams = <ReadError, WriteError>(streams: {
  readonly readable: Stream.Stream<Uint8Array, ReadError>;
  readonly writable: Sink.Sink<unknown, Uint8Array, unknown, WriteError>;
}): Transport => ({
  incoming: lines(Stream.mapError(streams.readable, closedBy("the transport could not be read"))),
  send: (outgoing) =>
    outgoing.pipe(
      Stream.map((message) => encoder.encode(`${message}\n`)),
      Stream.run(streams.writable),
      Effect.mapError(closedBy("the transport could not be written")),
      Effect.asVoid,
    ),
});

/** {@link fromStreams} over web streams. */
export const fromWebStreams = (streams: {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
}): Transport =>
  fromStreams({
    readable: Stream.fromReadableStream({
      evaluate: () => streams.readable,
      onError: (cause) => cause,
    }),
    writable: Sink.fromWritableStream({
      evaluate: () => streams.writable,
      onError: (cause) => cause,
    }),
  });

/**
 * A transport over an Effect `Socket`. A text frame is one message; bytes
 * are newline-delimited JSON. The socket opens when the connection starts
 * to read and closes with it.
 */
export const fromSocket = (socket: Socket.Socket): Transport => ({
  incoming: lines(
    Stream.unwrap(
      Effect.map(socket.reader, (reader) =>
        Stream.fromEffectRepeat(reader.pull).pipe(
          Stream.flattenArray,
          Stream.map((chunk) => (typeof chunk === "string" ? encoder.encode(`${chunk}\n`) : chunk)),
        ),
      ),
    ).pipe(Stream.mapError(closedBy("the socket closed"))),
  ),
  send: (outgoing) =>
    Effect.scoped(
      Effect.flatMap(socket.writer, (writer) =>
        Stream.runForEach(outgoing, (message) => writer.write(`${message}\n`)),
      ),
    ).pipe(Effect.mapError(closedBy("the socket could not be written"))),
});

/** Two transports joined in memory: what one sends, the other receives. */
export const memoryPair: Effect.Effect<readonly [Transport, Transport]> = /*@__PURE__*/ Effect.gen(
  function* () {
    const leftToRight = yield* Queue.make<string, Cause.Done>();
    const rightToLeft = yield* Queue.make<string, Cause.Done>();
    const end = (
      inbox: Queue.Queue<string, Cause.Done>,
      outbox: Queue.Queue<string, Cause.Done>,
    ): Transport => ({
      incoming: Stream.fromQueue(inbox),
      send: (outgoing) =>
        Effect.ensuring(
          Stream.runForEach(outgoing, (message) => Queue.offer(outbox, message)),
          Queue.end(outbox),
        ),
    });
    return [end(rightToLeft, leftToRight), end(leftToRight, rightToLeft)] as const;
  },
);

//#endregion

//#region Connection

/** How one side cancels a request it sent. */
export interface Cancellation {
  /** The notification that cancels a request. */
  readonly method: string;
  readonly params: (id: RequestId) => unknown;
  readonly requestId: (params: unknown) => RequestId | undefined;
  /** What a request cancelled by the peer is answered with. */
  readonly error: ErrorObject;
}

export type RequestFailure = ErrorResponse | HandlerDefect;

/**
 * What a connection does with the other side's messages. A request runs in
 * its own fiber, so requests run concurrently; notifications run one at a
 * time, in the order they arrived.
 */
export interface Handlers<R = never> {
  readonly requests?: ReadonlyMap<
    string,
    (params: unknown) => Effect.Effect<unknown, RequestFailure, R>
  >;
  readonly notifications?: ReadonlyMap<
    string,
    (params: unknown) => Effect.Effect<void, ProtocolViolation | HandlerDefect, R>
  >;
  /** A request whose method has no handler. Without it, the answer is `MethodNotFound`. */
  readonly unhandledRequest?: (
    method: string,
    params: unknown,
  ) => Effect.Effect<unknown, RequestFailure, R>;
  /** A notification whose method has no handler. Without it, it is dropped. */
  readonly unhandledNotification?: (
    method: string,
    params: unknown,
  ) => Effect.Effect<void, ProtocolViolation | HandlerDefect, R>;
}

export type RequestError = ErrorResponse | ProtocolViolation | TransportClosed | InvalidInput;

export interface Connection {
  /** Interrupting the call sends the {@link Cancellation} notification. */
  readonly request: (method: string, params: unknown) => Effect.Effect<unknown, RequestError>;
  readonly notify: (
    method: string,
    params: unknown,
  ) => Effect.Effect<void, TransportClosed | InvalidInput>;
  /** Adds handlers until the scope closes. They run in the context of this call. */
  readonly handle: <R>(handlers: Handlers<R>) => Effect.Effect<void, never, Scope.Scope | R>;
  /** Why the connection ended, once it has and every notification was handled. */
  readonly closed: Effect.Effect<TransportClosed>;
}

export interface ConnectOptions<R = never> {
  readonly cancellation?: Cancellation | undefined;
  /** Runs before the first message is read. */
  readonly setup?: ((connection: Connection) => Effect.Effect<void, never, R>) | undefined;
  /** What the peer got wrong, and what a handler failed with. Logged as a warning by default. */
  readonly report?:
    | ((problem: ProtocolViolation | HandlerDefect) => Effect.Effect<void>)
    | undefined;
  /**
   * How long a closing scope waits for the messages already sent to be
   * written.
   * @default "5 seconds"
   */
  readonly flushTimeout?: Duration.Input | undefined;
}

type BoundRequest = (params: unknown) => Effect.Effect<unknown, RequestFailure>;
type BoundNotification = (
  params: unknown,
) => Effect.Effect<void, ProtocolViolation | HandlerDefect>;
type BoundUnhandledRequest = (
  method: string,
  params: unknown,
) => Effect.Effect<unknown, RequestFailure>;
type BoundUnhandledNotification = (
  method: string,
  params: unknown,
) => Effect.Effect<void, ProtocolViolation | HandlerDefect>;

interface InboundNotification {
  readonly method: string;
  readonly params: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRequestId = (value: unknown): value is RequestId =>
  typeof value === "string" || (typeof value === "number" && Number.isInteger(value));

const errorObjectOf = (value: unknown): ErrorObject | undefined =>
  isRecord(value) &&
  typeof value.code === "number" &&
  Number.isInteger(value.code) &&
  typeof value.message === "string"
    ? { code: value.code, message: value.message, data: value.data }
    : undefined;

const parse = (text: string): { readonly json: unknown } | undefined => {
  try {
    return { json: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

const serialize = (message: unknown): string | InvalidInput => {
  try {
    return JSON.stringify(message);
  } catch (cause) {
    return unsendable(cause);
  }
};

const logged = (problem: ProtocolViolation | HandlerDefect): Effect.Effect<void> =>
  Effect.logWarning(`${problem._tag}: ${problem.message}`);

/**
 * Speak JSON-RPC over `transport` until the scope closes or the transport
 * does. Every request still waiting then fails with {@link TransportClosed},
 * and every running handler is interrupted.
 */
export const connect = <R = never>(
  transport: Transport,
  options: ConnectOptions<R> = {},
): Effect.Effect<Connection, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const { cancellation } = options;
    const report = options.report ?? logged;
    const outbox = yield* Queue.make<string, Cause.Done>();
    const inbox = yield* Queue.make<InboundNotification, Cause.Done>();
    const running = yield* FiberMap.make<RequestId>();
    const closed = Deferred.makeUnsafe<TransportClosed>();
    const waiting = new Map<RequestId, Deferred.Deferred<unknown, RequestError>>();
    const cancelled = new Set<RequestId>();
    const requests = new Map<string, BoundRequest>();
    const notifications = new Map<string, Set<BoundNotification>>();
    const unhandledNotifications = new Set<BoundUnhandledNotification>();
    let unhandledRequest: BoundUnhandledRequest | undefined;
    let closure: TransportClosed | undefined;
    let lastId = 0;

    const write = (message: Record<string, unknown>): InvalidInput | undefined => {
      const text = serialize({ jsonrpc: "2.0", ...message });
      if (typeof text !== "string") return text;
      Queue.offerUnsafe(outbox, text);
      return undefined;
    };

    const shutdown = (reason: TransportClosed): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (closure !== undefined) return Effect.void;
        closure = reason;
        for (const deferred of waiting.values()) Deferred.doneUnsafe(deferred, Exit.fail(reason));
        waiting.clear();
        Queue.endUnsafe(outbox);
        Queue.endUnsafe(inbox);
        return FiberMap.clear(running);
      });

    const refuse = (
      reason: ProtocolViolation["reason"],
      code: number,
      message: string,
      received: unknown,
    ): Effect.Effect<void> => {
      write({ id: null, error: { code, message } });
      return report(new ProtocolViolation({ reason, message, received }));
    };

    const answer = (
      id: RequestId,
      method: string,
      exit: Exit.Exit<unknown, RequestFailure>,
    ): Effect.Effect<void> => {
      const wasCancelled = cancelled.delete(id);
      if (closure !== undefined) return Effect.void;
      if (Exit.isSuccess(exit)) {
        const unsendableResult = write({
          id,
          result: exit.value === undefined ? null : exit.value,
        });
        if (unsendableResult === undefined) return Effect.void;
        write({ id, error: { code: ErrorCode.InternalError, message: "Internal error" } });
        return report(
          new HandlerDefect({ method, message: unsendableResult.message, cause: unsendableResult }),
        );
      }
      const failure = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
      if (failure instanceof ErrorResponse) {
        const { code, message, data } = failure;
        const unsendableData = write({ id, error: { code, message, data } });
        if (unsendableData !== undefined) write({ id, error: { code, message } });
        return Effect.void;
      }
      if (failure === undefined && Cause.hasInterruptsOnly(exit.cause)) {
        if (wasCancelled && cancellation !== undefined) write({ id, error: cancellation.error });
        return Effect.void;
      }
      write({ id, error: { code: ErrorCode.InternalError, message: "Internal error" } });
      return report(
        failure ??
          new HandlerDefect({
            method,
            message: `the handler of ${method} threw: ${String(Cause.squash(exit.cause))}`,
            cause: exit.cause,
          }),
      );
    };

    const serve = (id: RequestId, method: string, params: unknown): Effect.Effect<void> => {
      if (FiberMap.hasUnsafe(running, id)) {
        return refuse(
          "InvalidMessage",
          ErrorCode.InvalidRequest,
          `Invalid request: the id ${String(id)} is already in use`,
          { id, method },
        );
      }
      const handler = requests.get(method);
      const fallback = unhandledRequest;
      const handled =
        handler !== undefined
          ? Effect.suspend(() => handler(params))
          : fallback !== undefined
            ? Effect.suspend(() => fallback(method, params))
            : Effect.fail(methodNotFound(method));
      return Effect.asVoid(
        FiberMap.run(
          running,
          id,
          Effect.onExit(handled, (exit) => Effect.suspend(() => answer(id, method, exit))),
        ),
      );
    };

    const cancel = (params: unknown): void => {
      const id = cancellation?.requestId(params);
      if (id === undefined) return;
      const fiber = FiberMap.getUnsafe(running, id);
      if (Option.isNone(fiber)) return;
      cancelled.add(id);
      fiber.value.interruptUnsafe();
    };

    const settle = (id: RequestId, message: Record<string, unknown>): void => {
      const deferred = waiting.get(id);
      if (deferred === undefined) return;
      waiting.delete(id);
      if (!Object.hasOwn(message, "error")) {
        Deferred.doneUnsafe(deferred, Exit.succeed(message.result));
        return;
      }
      const error = errorObjectOf(message.error);
      Deferred.doneUnsafe(
        deferred,
        Exit.fail(
          error === undefined
            ? new ProtocolViolation({
                reason: "InvalidMessage",
                message: "the response's error is no JSON-RPC error object",
                received: message.error,
              })
            : new ErrorResponse(error),
        ),
      );
    };

    const receive = (text: string): Effect.Effect<void> => {
      if (closure !== undefined) return Effect.void;
      const parsed = parse(text);
      if (parsed === undefined) {
        return refuse("ParseError", ErrorCode.ParseError, "Parse error", text);
      }
      const message = parsed.json;
      if (Array.isArray(message)) {
        return refuse(
          "Batch",
          ErrorCode.InvalidRequest,
          "Invalid request: batches are not supported",
          message,
        );
      }
      if (!isRecord(message)) {
        return refuse("InvalidMessage", ErrorCode.InvalidRequest, "Invalid request", message);
      }
      if (typeof message.method === "string") {
        if (!Object.hasOwn(message, "id")) {
          if (cancellation !== undefined && message.method === cancellation.method) {
            cancel(message.params);
          } else {
            Queue.offerUnsafe(inbox, { method: message.method, params: message.params });
          }
          return Effect.void;
        }
        return isRequestId(message.id)
          ? serve(message.id, message.method, message.params)
          : refuse(
              "InvalidMessage",
              ErrorCode.InvalidRequest,
              "Invalid request: the id is neither a string nor an integer",
              message,
            );
      }
      if (Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) {
        if (isRequestId(message.id)) {
          settle(message.id, message);
          return Effect.void;
        }
        const error = errorObjectOf(message.error);
        return report(
          new ProtocolViolation({
            reason: error === undefined ? "InvalidMessage" : "Rejected",
            message:
              error === undefined
                ? "a response without an id"
                : `the peer refused a message: ${error.message} (${error.code})`,
            received: message,
          }),
        );
      }
      return refuse("InvalidMessage", ErrorCode.InvalidRequest, "Invalid request", message);
    };

    const deliver = ({ method, params }: InboundNotification): Effect.Effect<void> => {
      const bound = notifications.get(method);
      const handlers: ReadonlyArray<Effect.Effect<void, ProtocolViolation | HandlerDefect>> =
        bound !== undefined && bound.size > 0
          ? Array.from(bound, (handler) => Effect.suspend(() => handler(params)))
          : Array.from(unhandledNotifications, (handler) =>
              Effect.suspend(() => handler(method, params)),
            );
      return Effect.forEach(
        handlers,
        (handler) =>
          handler.pipe(
            Effect.catch(report),
            Effect.catchDefect((defect) =>
              report(
                new HandlerDefect({
                  method,
                  message: `the handler of ${method} threw: ${String(defect)}`,
                  cause: defect,
                }),
              ),
            ),
          ),
        { discard: true },
      );
    };

    const request: Connection["request"] = (method, params) =>
      Effect.suspend(() => {
        if (closure !== undefined) return Effect.fail(closure);
        const id = ++lastId;
        const unsendableParams = write({
          id,
          method,
          ...(params === undefined || params === null ? {} : { params }),
        });
        if (unsendableParams !== undefined) return Effect.fail(unsendableParams);
        const deferred = Deferred.makeUnsafe<unknown, RequestError>();
        waiting.set(id, deferred);
        return Effect.onInterrupt(Deferred.await(deferred), () =>
          Effect.sync(() => {
            if (!waiting.delete(id) || closure !== undefined || cancellation === undefined) return;
            write({ method: cancellation.method, params: cancellation.params(id) });
          }),
        );
      });

    const notify: Connection["notify"] = (method, params) =>
      Effect.suspend((): Effect.Effect<void, TransportClosed | InvalidInput> => {
        if (closure !== undefined) return Effect.fail(closure);
        const unsendableParams = write({
          method,
          ...(params === undefined || params === null ? {} : { params }),
        });
        return unsendableParams === undefined ? Effect.void : Effect.fail(unsendableParams);
      });

    const handle: Connection["handle"] = <HR>(handlers: Handlers<HR>) =>
      Effect.flatMap(Effect.context<HR>(), (context) => {
        const boundRequests = new Map<string, BoundRequest>();
        for (const [method, handler] of handlers.requests ?? []) {
          boundRequests.set(method, (params) => Effect.provideContext(handler(params), context));
        }
        const boundNotifications = new Map<string, BoundNotification>();
        for (const [method, handler] of handlers.notifications ?? []) {
          boundNotifications.set(method, (params) =>
            Effect.provideContext(handler(params), context),
          );
        }
        const { unhandledRequest: onRequest, unhandledNotification: onNotification } = handlers;
        const boundUnhandledRequest: BoundUnhandledRequest | undefined =
          onRequest === undefined
            ? undefined
            : (method, params) => Effect.provideContext(onRequest(method, params), context);
        const boundUnhandledNotification: BoundUnhandledNotification | undefined =
          onNotification === undefined
            ? undefined
            : (method, params) => Effect.provideContext(onNotification(method, params), context);
        return Effect.acquireRelease(
          Effect.sync(() => {
            for (const [method, handler] of boundRequests) requests.set(method, handler);
            for (const [method, handler] of boundNotifications) {
              const bound = notifications.get(method) ?? new Set();
              bound.add(handler);
              notifications.set(method, bound);
            }
            if (boundUnhandledRequest !== undefined) unhandledRequest = boundUnhandledRequest;
            if (boundUnhandledNotification !== undefined) {
              unhandledNotifications.add(boundUnhandledNotification);
            }
          }),
          () =>
            Effect.sync(() => {
              for (const [method, handler] of boundRequests) {
                if (requests.get(method) === handler) requests.delete(method);
              }
              for (const [method, handler] of boundNotifications) {
                notifications.get(method)?.delete(handler);
              }
              if (unhandledRequest === boundUnhandledRequest) unhandledRequest = undefined;
              if (boundUnhandledNotification !== undefined) {
                unhandledNotifications.delete(boundUnhandledNotification);
              }
            }),
        );
      });

    const connection: Connection = { request, notify, handle, closed: Deferred.await(closed) };

    if (options.setup !== undefined) yield* options.setup(connection);

    yield* Effect.forkScoped(
      Effect.ensuring(
        Stream.runForEach(Stream.fromQueue(inbox), deliver),
        Effect.sync(() =>
          Deferred.doneUnsafe(
            closed,
            Exit.succeed(closure ?? new TransportClosed({ message: "the connection was closed" })),
          ),
        ),
      ),
    );
    const writer = yield* Effect.forkScoped(
      Effect.catch(transport.send(Stream.fromQueue(outbox)), shutdown),
    );
    yield* Effect.forkScoped(
      Effect.matchCauseEffect(Stream.runForEach(transport.incoming, receive), {
        onSuccess: () =>
          shutdown(new TransportClosed({ message: "the peer closed the connection" })),
        onFailure: (cause) => {
          const failure = Cause.findErrorOption(cause);
          return shutdown(
            Option.isSome(failure)
              ? failure.value
              : new TransportClosed({
                  message: Cause.hasInterruptsOnly(cause)
                    ? "the connection was closed"
                    : `the connection failed: ${String(Cause.squash(cause))}`,
                  cause,
                }),
          );
        },
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.andThen(
        shutdown(new TransportClosed({ message: "the connection was closed" })),
        Effect.timeoutOption(Fiber.await(writer), options.flushTimeout ?? "5 seconds"),
      ),
    );
    return connection;
  });

//#endregion
