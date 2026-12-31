/**
 * A connection on which both sides send messages, and either side may ask the
 * other for a reply. A generated module describes the messages, as it does
 * REST operations, so a patch on the model changes them; an SDK writes only
 * how to connect and how a message looks on the wire.
 *
 *   {@link request}  we ask, the peer answers    an `Effect` of the reply
 *   {@link notify}   we send, no answer          an `Effect<void>`
 *   {@link events}   the peer sends, no answer   a `Stream`, or a handler given to {@link open}
 *   {@link Ask}      the peer asks, we answer    a handler given to {@link open}
 *
 * A {@link Wire} turns messages into frames and back: {@link jsonRpc} for
 * JSON-RPC 2.0, {@link typedJson} for JSON objects named by their `type`. A {@link Transport} moves the frames.
 *
 * `effect/rpc` matches replies to requests and runs the handlers. It decodes
 * nothing here: it turns a value that does not match its schema into a defect,
 * so the schemas are applied around it, where a mismatch is a typed failure.
 */

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import type { FromClientEncoded, FromServerEncoded } from "effect/rpc/RpcMessage";
import { RequestId } from "effect/rpc/RpcMessage";
import { ClientAbort } from "effect/rpc/RpcSchema";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import type * as AST from "effect/SchemaAST";
import * as Scope from "effect/Scope";
import type * as Sink from "effect/Sink";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { unwrapRedactedDeep } from "./plain-values.ts";
import { mapKeys, matchTypedError } from "./protocol-http.ts";
import { checkResponse, type SchemaMismatch, withholdActual } from "./response-validation.ts";
import * as Lite from "./schema-lite-typed.ts";
import { wrapSensitive } from "./sensitive.ts";
import * as Telemetry from "./telemetry.ts";
import { closeOf, type Frame } from "./websocket.ts";

//#region Messages

type SchemaLike = { readonly ast: AST.AST };
type ErrorClass = new (...args: any[]) => { readonly _tag: string };

/** A message the peer sends unasked. `type` is its name on the wire. */
export interface Event {
  readonly type: string;
  readonly input: SchemaLike;
}

/** What a message's span is made of, from its generated module. Without it, a message has none. */
export interface Traced {
  readonly telemetry?: Telemetry.ServiceTelemetry;
  readonly span?: Telemetry.SpanConfig | string;
}

/** A question the peer asks. `key` is its handler's name. */
export interface Ask extends Event, Traced {
  readonly key: string;
  readonly output?: SchemaLike;
}

/** A handler's refusal: what the peer gets in place of an answer. */
export class AskRefused
  extends /*@__PURE__*/ Lite.TaggedError<AskRefused>()("AskRefused", {
    message: Lite.String,
    /** Without one, JSON-RPC sends -32603: what -32000 to -32099 mean differs by protocol. */
    code: /*@__PURE__*/ Lite.optional(Lite.Number),
    /** Details for the peer, as JSON: the `data` of a JSON-RPC error. */
    data: /*@__PURE__*/ Lite.optional(Lite.Unknown),
  }) {}

/** Answers to what the peer asks, by {@link Ask.key}. */
export type Handlers<R = never> = Readonly<
  Record<string, ((input: any) => Effect.Effect<unknown, AskRefused, R>) | undefined>
>;

/** What handles the peer's events, by {@link Event.type}. */
export type EventHandlers<R = never> = Readonly<
  Record<string, ((input: any) => Effect.Effect<unknown, unknown, R>) | undefined>
>;

//#endregion

//#region Wire

export type MessageId = string | number;

/** Our answer to an ask. The last four say why no handler answered it. */
export type Answer =
  | { readonly _tag: "Success"; readonly value: unknown }
  | {
      readonly _tag: "Failure";
      readonly code?: number;
      readonly message: string;
      readonly data?: unknown;
    }
  | { readonly _tag: "MethodNotFound" }
  | { readonly _tag: "InvalidPayload"; readonly message: string }
  | { readonly _tag: "HandlerCrashed" }
  /** The peer cancelled it with a {@link IncomingMessage} `Cancel`. */
  | { readonly _tag: "Cancelled" };

export type OutgoingMessage =
  | {
      readonly _tag: "Request";
      readonly id: MessageId;
      readonly method: string;
      /** `null` for a message without one. */
      readonly payload: unknown;
    }
  | { readonly _tag: "Notification"; readonly method: string; readonly payload: unknown }
  | { readonly _tag: "Answer"; readonly id: MessageId; readonly answer: Answer };

export type IncomingMessage<E> =
  | {
      readonly _tag: "Request";
      readonly id: MessageId;
      readonly method: string;
      readonly payload: unknown;
    }
  | { readonly _tag: "Notification"; readonly method: string; readonly payload: unknown }
  | {
      readonly _tag: "Reply";
      readonly id: MessageId;
      readonly reply:
        | { readonly _tag: "Success"; readonly value: unknown }
        | { readonly _tag: "Failure"; readonly error: unknown };
    }
  /** The peer no longer waits for our answer to the request `id`: its handler is interrupted. */
  | { readonly _tag: "Cancel"; readonly id: MessageId }
  /**
   * A frame that can't be read. It may have been any reply, so it fails every
   * waiting request, unless `skipped` says why it only goes to
   * {@link OpenOptions.onProblem}. That text is logged, so it holds nothing the
   * peer wrote.
   */
  | { readonly _tag: "Unreadable"; readonly error: E; readonly skipped?: string };

/** How the messages look on the wire. */
export interface Wire<E> {
  readonly encode: (message: OutgoingMessage) => Effect.Effect<Frame, E>;
  /** The messages in a frame, in order. A failure ends the connection. */
  readonly decode: (frame: Frame) => Effect.Effect<ReadonlyArray<IncomingMessage<E>>, E>;
  /** What tells the peer that the request `id` was interrupted. Without it, the peer is not told. */
  readonly cancel?: (id: MessageId) => OutgoingMessage;
}

/** Moves whole frames between the two sides. */
export interface Transport<E> {
  /** The next frames, in order. Fails with `Cause.Done` when the peer closed the connection cleanly. */
  readonly pull: Effect.Effect<ReadonlyArray<Frame>, E | Cause.Done>;
  readonly write: (frame: Frame) => Effect.Effect<void, E>;
  /** Runs once, as soon as the connection ends. */
  readonly close?: Effect.Effect<void>;
}

//#endregion

//#region Line transport

const encoder = /*@__PURE__*/ new TextEncoder();

type Bytes = readonly [Uint8Array, ...Uint8Array[]];

/** How long a socket that closes waits for its sink to take what was written. */
const FLUSH_TIMEOUT = "5 seconds";

/**
 * A socket over the two streams of a process or of this one (`effect/Stdio`),
 * for {@link lineTransport}; `Socket.fromTransformStream` does it for a pair of
 * web streams. The end of `readable` closes it cleanly. A write waits until
 * `writable` has taken it, and `writable` ends when the socket closes.
 */
export const socketFromStreams = <ReadError, WriteError>(streams: {
  readonly readable: Stream.Stream<Uint8Array, ReadError>;
  readonly writable: Sink.Sink<unknown, Uint8Array, unknown, WriteError>;
}): Socket.Socket => {
  const failure = (reason: Socket.SocketErrorReason) => new Socket.SocketError({ reason });
  const closed = ({ code, reason }: Socket.CloseEvent) =>
    failure(new Socket.SocketCloseError({ code, closeReason: reason }));
  let closeReader: (event: Socket.CloseEvent) => Effect.Effect<unknown> = () => Effect.void;

  const reader: Socket.Socket["reader"] = Effect.gen(function* () {
    const inbox = yield* Queue.bounded<Uint8Array, Socket.SocketError>(16);
    closeReader = (event) => Queue.fail(inbox, closed(event));
    yield* Effect.addFinalizer(() => closeReader(new Socket.CloseEvent()));
    yield* Stream.runForEachWhile(streams.readable, (bytes) => Queue.offer(inbox, bytes)).pipe(
      Effect.matchCauseEffect({
        onSuccess: () => closeReader(new Socket.CloseEvent()),
        onFailure: (cause) =>
          Queue.fail(inbox, failure(new Socket.SocketReadError({ cause: Cause.squash(cause) }))),
      }),
      Effect.forkScoped,
    );
    return { pull: Queue.takeAll(inbox), upgrade: Socket.SocketUpgradeError.unsupported };
  });

  const writer: Socket.Socket["writer"] = Effect.gen(function* () {
    type Write = { readonly bytes: Bytes; readonly taken: Deferred.Deferred<void> };
    const outbox = yield* Queue.unbounded<Write, Cause.Done>();
    const ended = yield* Deferred.make<never, Socket.SocketError>();
    let writing: Write | undefined;
    // The sink has taken a write when it asks for the next one.
    const next = Effect.suspend(() => {
      if (writing !== undefined) Deferred.doneUnsafe(writing.taken, Exit.void);
      return Effect.map(Queue.take(outbox), (write) => {
        writing = write;
        return write.bytes;
      });
    });
    const sink = yield* Stream.run(Stream.fromPull(Effect.succeed(next)), streams.writable).pipe(
      Effect.matchCauseEffect({
        onSuccess: () => Deferred.fail(ended, closed(new Socket.CloseEvent())),
        onFailure: (cause) =>
          Deferred.fail(
            ended,
            failure(new Socket.SocketWriteError({ cause: Cause.squash(cause) })),
          ),
      }),
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() =>
      Effect.andThen(Queue.end(outbox), Effect.timeoutOption(Fiber.await(sink), FLUSH_TIMEOUT)),
    );
    const write = (bytes: Bytes) =>
      Effect.suspend(() => {
        const taken = Deferred.makeUnsafe<void>();
        return Effect.andThen(
          Queue.offer(outbox, { bytes, taken }),
          Effect.raceFirst(Deferred.await(taken), Deferred.await(ended)),
        );
      });
    const bytesOf = (chunk: Uint8Array | string) =>
      typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    return {
      write: (chunk) =>
        Socket.isCloseEvent(chunk)
          ? Effect.andThen(closeReader(chunk), Effect.asVoid(Queue.end(outbox)))
          : write([bytesOf(chunk)]),
      writeAll: ([first, ...rest]) => write([bytesOf(first), ...rest.map(bytesOf)]),
    };
  });

  return Socket.make({ reader, writer });
};

const NEWLINE = 0x0a;

/** The same bytes, until a line has more than `limit`: the lines before it, then `tooLong`. */
const limitLines = <E>(
  pull: Effect.Effect<Bytes, E>,
  limit: number,
  tooLong: Effect.Effect<never, E>,
): Effect.Effect<Bytes, E> => {
  let size = 0;
  /** The part of `chunk` before a line that is too long. */
  const within = (chunk: Uint8Array): Uint8Array => {
    let start = 0;
    while (true) {
      const newline = chunk.indexOf(NEWLINE, start);
      size += (newline === -1 ? chunk.length : newline) - start;
      if (size > limit) return chunk.subarray(0, start);
      if (newline === -1) return chunk;
      size = 0;
      start = newline + 1;
    }
  };
  return Effect.suspend(() =>
    size > limit
      ? tooLong
      : Effect.map(pull, ([first, ...rest]): Bytes => {
          const kept: [Uint8Array, ...Uint8Array[]] = [within(first)];
          for (const chunk of rest) {
            if (size > limit) break;
            kept.push(within(chunk));
          }
          return kept;
        }),
  );
};

/**
 * One frame in each line, over a socket the caller opened: TCP, a unix socket,
 * or a stream pair ({@link socketFromStreams}). It reads the socket until
 * the ambient scope closes. A frame must not contain a newline; JSON has none.
 */
export const lineTransport = <E>(
  socket: Socket.Socket,
  options: {
    readonly onError: (error: Socket.SocketError) => E;
    /**
     * The longest line the peer may send, in bytes. A longer one ends the
     * connection, as a `SocketCloseError` with code 1009, before it is all in
     * memory: a request it answers would wait for ever. @default no limit
     */
    readonly maxMessageBytes?: number;
  },
): Effect.Effect<Transport<E>, E, Scope.Scope> =>
  Effect.gen(function* () {
    const { onError, maxMessageBytes } = options;
    const unlimited = yield* Effect.mapError(Socket.readerBytes(socket), onError);
    const bytes =
      maxMessageBytes === undefined
        ? unlimited
        : limitLines(
            unlimited,
            maxMessageBytes,
            Effect.fail(
              new Socket.SocketError({
                reason: new Socket.SocketCloseError({
                  code: 1009,
                  closeReason: `a message is larger than ${maxMessageBytes} bytes`,
                }),
              }),
            ),
          );
    const writer = yield* socket.writer;
    const pull = yield* Stream.fromPull(
      Effect.succeed(
        Effect.mapError(bytes, (error) =>
          closeOf(error)?.code === 1000 ? Cause.Done() : onError(error),
        ),
      ),
    ).pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter((line) => line.trim() !== ""),
      Stream.toPull,
    );
    return {
      pull,
      write: (frame) =>
        Effect.mapError(
          typeof frame === "string"
            ? writer.write(`${frame}\n`)
            : writer.writeAll([frame, encoder.encode("\n")]),
          onError,
        ),
      close: Effect.ignore(writer.write(new Socket.CloseEvent(1000)), { log: "Debug" }),
    };
  });

//#endregion

//#region Connection

export interface Connection<E> {
  /** Sends a request and waits for the reply to it, as the wire carries both. */
  readonly request: (
    type: string,
    payload: unknown,
  ) => Effect.Effect<Extract<IncomingMessage<E>, { _tag: "Reply" }>["reply"], E>;
  /** Sends a message the peer does not answer. Succeeds once the transport has it. */
  readonly notify: (type: string, payload: unknown) => Effect.Effect<void, E>;
  /**
   * The peer's messages of one type, from the start of the connection, until
   * it ends. Each message goes to one reader, so read a type once.
   */
  readonly events: (type: string) => Stream.Stream<unknown, E>;
  /**
   * Waits until {@link Bindings.onEvent} has handled every event that
   * arrived before now. A reply arrives after the events the peer sent before
   * it, so once a request returns, this waits for those. Events in a stream,
   * or held for {@link handle}, are not waited for. It also returns when the
   * connection's scope closes. An event handler that waits for it waits for
   * itself.
   */
  readonly drained: Effect.Effect<void>;
  /**
   * Waits until the connection ends, and gives the failure that says why: the
   * one its requests fail with from then on. It then waits for {@link drained},
   * so {@link Bindings.onEvent} has handled every event that arrived before the
   * end, unless the connection's scope closed, which interrupts it. An event
   * handler that waits for it waits for itself.
   */
  readonly closed: Effect.Effect<E>;
  /**
   * Adds messages and handlers for the rest of the connection. A type bound
   * again takes the new schema and handler; its old handler stays if there is
   * no new one. Events that wait in a stream go to the handler that replaces it.
   */
  readonly handle: <R = never>(bindings: Bindings<R>) => Effect.Effect<void, never, R>;
  /** The failure for a value that does not match its schema. */
  readonly invalid: (invalid: InvalidMessage) => E;
}

export interface InvalidMessage {
  readonly type: string;
  readonly body: unknown;
  readonly cause: unknown;
}

/** What went wrong on a connection with no caller to fail. `type` names the message. */
export type Problem<E> =
  /** The handler of an ask crashed. The peer got an internal error. */
  | { readonly _tag: "AskCrashed"; readonly type: string; readonly cause: unknown }
  /** The handler of an ask returned a value that can't be sent. The peer got an internal error. */
  | { readonly _tag: "UnsendableAnswer"; readonly type: string; readonly cause: unknown }
  /** An {@link AskRefused} has `data` that is not JSON. The peer got the refusal without it. */
  | { readonly _tag: "UnsendableRefusalData"; readonly type: string; readonly cause: unknown }
  /** The handler of an event failed or crashed. */
  | { readonly _tag: "EventHandlerFailed"; readonly type: string; readonly cause: unknown }
  /** An event that does not match its schema was skipped. `error` and `cause` hold what it had. */
  | {
      readonly _tag: "InvalidEvent";
      readonly type: string;
      readonly error: E;
      readonly cause: SchemaMismatch;
    }
  /** A frame that can't be read was skipped, for the reason `skipped`. `error` holds the frame. */
  | { readonly _tag: "Unreadable"; readonly error: E; readonly skipped: string };

/** Logs a problem, without what the peer sent. */
const logProblem = <E>(problem: Problem<E>): Effect.Effect<void> => {
  switch (problem._tag) {
    case "AskCrashed":
      return Effect.logError(`The handler of ${problem.type} crashed`, problem.cause);
    case "UnsendableAnswer":
      return Effect.logError(
        `The handler of ${problem.type} returned a value that can't be sent`,
        problem.cause,
      );
    case "UnsendableRefusalData":
      return Effect.logError(
        `The handler of ${problem.type} refused with data that can't be sent`,
        problem.cause,
      );
    case "EventHandlerFailed":
      return Effect.logError(`The handler of ${problem.type} failed`, problem.cause);
    case "InvalidEvent":
      return Effect.logWarning(
        `Skipped a ${problem.type} message that does not match its schema`,
        withholdActual(problem.cause),
      );
    case "Unreadable":
      return Effect.logWarning(`Skipped an unreadable frame: ${problem.skipped}`);
  }
};

/** A message of a type that no list has. */
export interface UnknownMessage {
  readonly type: string;
  /** As the wire has it, unchecked and with its secrets. `null` for a message without one. */
  readonly payload: unknown;
}

/** The messages the peer can send, and what handles them. */
export interface Bindings<R = never> {
  /** The events the API can send, from its generated module. */
  readonly events?: ReadonlyArray<Event>;
  /** What the peer can ask, from its generated module. */
  readonly asks?: ReadonlyArray<Ask>;
  /** An ask with no handler is answered "method not found". */
  readonly handlers?: Handlers<R>;
  /**
   * Handles events in place of their stream: one at a time, in the order they
   * arrived, whatever their type. What a handler fails with, and an event that
   * does not match its schema, go to {@link OpenOptions.onProblem}.
   */
  readonly onEvent?: EventHandlers<R>;
  /**
   * Answers an ask that is in no {@link asks}, such as a protocol's extension,
   * with a JSON value. @default such an ask is answered "method not found"
   */
  readonly onUnknownAsk?: (message: UnknownMessage) => Effect.Effect<unknown, AskRefused, R>;
  /**
   * Handles an event that is in no {@link events}, in turn with those of
   * {@link onEvent}. @default such an event is skipped
   */
  readonly onUnknownEvent?: (message: UnknownMessage) => Effect.Effect<unknown, unknown, R>;
}

export interface OpenOptions<E, R> extends Bindings<R> {
  /**
   * Holds every ask and event that nothing here handles or streams, in order,
   * until the first {@link Connection.handle}: for a protocol that agrees on
   * its version first. More than {@link eventBuffer} held end the connection.
   * @default false: such an ask is answered "method not found", and such an event skipped
   */
  readonly holdUntilHandled?: boolean;
  readonly wire: Wire<E>;
  readonly transport: Transport<E>;
  readonly onInvalid: (invalid: InvalidMessage) => E;
  /**
   * The failure for a request on a connection that closed cleanly: `by` the
   * peer, or with the `scope` it was opened in.
   */
  readonly onClosed: (by: "peer" | "scope") => E;
  /** The failure of an event stream whose reader fell {@link eventBuffer} messages behind. */
  readonly onOverflow: (type: string) => E;
  /**
   * Messages of one type held until they are read. More than this many waiting
   * for {@link Bindings.onEvent}, of all types, end the connection.
   * @default 1024
   */
  readonly eventBuffer?: number;
  /** Ends the connection when an event stream overflows. @default false: only that stream fails */
  readonly closeOnOverflow?: boolean;
  /**
   * An event that does not match its schema is skipped, and goes to
   * {@link onProblem}.
   * @default false: it fails its stream
   */
  readonly skipInvalidEvents?: boolean;
  /**
   * Told what no caller can be. The connection waits for it before it goes on,
   * and logs a crash of it. @default logs the problem, without what the peer sent
   */
  readonly onProblem?: (problem: Problem<E>) => Effect.Effect<void, never, R>;
  /** The id of the n-th request, counted from 1. @default n */
  readonly requestId?: (n: number) => MessageId;
}

const PEER = 0;

/** A value as the wire has it: wire names, secrets unwrapped, unset members left out. */
const encode = <E>(
  schema: SchemaLike,
  type: string,
  value: unknown,
  onInvalid: (invalid: InvalidMessage) => E,
): Effect.Effect<unknown, E> =>
  value === undefined
    ? Effect.succeed(null)
    : Effect.try({
        try: () => mapKeys(schema.ast, unwrapRedactedDeep(value), "encode", undefined, true),
        catch: (cause) => onInvalid({ type, body: undefined, cause }),
      });

/** A wire value as the caller sees it, checked under the fiber's `ResponseValidation`. */
const decode = <E>(
  schema: SchemaLike,
  type: string,
  body: unknown,
  onInvalid: (invalid: InvalidMessage & { readonly cause: SchemaMismatch }) => E,
): Effect.Effect<unknown, E> =>
  Effect.withFiber((fiber) => {
    const value = mapKeys(schema.ast, body, "decode", undefined, true);
    const cause = checkResponse(fiber.context as Context.Context<any>, schema.ast, value);
    return cause === undefined
      ? Effect.succeed(wrapSensitive(schema.ast, value))
      : Effect.fail(onInvalid({ type, body, cause }));
  });

/** `run` in the span of its message, if it has one. */
const inSpan = <E>(
  message: Traced & {
    readonly type: string;
    readonly input: SchemaLike;
    readonly output?: SchemaLike;
  },
  run: (input: any) => Effect.Effect<unknown, E, any>,
):
  | ((input: unknown, callSite?: () => string | undefined) => Effect.Effect<unknown, E, any>)
  | undefined => {
  const {
    telemetry,
    span,
    type,
    input: { ast },
    output = Lite.Unknown,
  } = message;
  if (telemetry === undefined && span === undefined) return undefined;
  const info = Telemetry.operationInfo(telemetry, span, type, ast);
  const schemas = { input: ast, output: output.ast };
  return (input, callSite) =>
    Effect.catchCause(
      Effect.withFiber((fiber) =>
        Telemetry.operationSpan(
          fiber,
          fiber.getRef(Telemetry.Debug),
          info,
          callSite,
          input,
          run,
          schemas,
        ),
      ),
      (cause) => Telemetry.failAtCallSite(info.name, cause, callSite),
    );
};

const passThrough = (tag: string) =>
  Rpc.make(tag, { payload: Schema.Unknown, success: Schema.Unknown, error: Schema.Unknown });

const jsonOf = (value: unknown): Effect.Effect<unknown, unknown> =>
  Effect.try({ try: () => JSON.parse(JSON.stringify(value)), catch: (cause) => cause });

/** Who reads the events of one type. */
type Reader<E> =
  | {
      readonly _tag: "Stream";
      readonly input: SchemaLike;
      readonly queue: Queue.Queue<unknown, E | Cause.Done>;
    }
  | {
      readonly _tag: "Handler";
      readonly input: SchemaLike;
      readonly handle: (input: any) => Effect.Effect<unknown, unknown, Scope.Scope>;
    };

/** A handler in the context it was bound in, except for the scope of each call. */
const inContext = <A, E, R>(
  handling: Effect.Effect<A, E, R>,
  context: Context.Context<R>,
): Effect.Effect<A, E, Scope.Scope> =>
  Effect.updateContext(handling, (call: Context.Context<Scope.Scope>) =>
    Context.add(context, Scope.Scope, Context.get(call, Scope.Scope)),
  );

/** Every request goes through one RPC, whose payload names the message. So does every ask. */
const REQUEST = "request";
const ASK = "ask";

const answerOf = (response: FromServerEncoded): Answer | undefined => {
  if (response._tag !== "Exit") return undefined;
  if (response.exit._tag === "Success") return response.exit.value as Answer;
  return { _tag: "HandlerCrashed" };
};

/**
 * Opens a connection over `transport` in the ambient scope and starts reading
 * it. When the connection ends, waiting requests fail, event streams end or
 * fail, and running handlers are interrupted.
 */
export const open = <E, R = never>(
  options: OpenOptions<E, R>,
): Effect.Effect<Connection<E>, never, Scope.Scope | R> =>
  Effect.gen(function* () {
    const { transport, wire, onInvalid } = options;
    const context = yield* Effect.context<Scope.Scope | R>();
    const { onProblem = logProblem } = options;
    const report = (problem: Problem<E>): Effect.Effect<void> =>
      Effect.suspend(() => onProblem(problem)).pipe(
        Effect.catchCause((cause) => Effect.logError("`onProblem` crashed", Cause.squash(cause))),
        Effect.provideContext(context),
      );
    // Handlers of asks end after the connection does, so that they answer nothing.
    const askScope = yield* Scope.fork(yield* Effect.scope);
    type Answering = (body: unknown) => Effect.Effect<Answer, never, Scope.Scope>;
    const answers = new Map<string, Answering>();
    /** The type of every ask in a list, with a handler or not. */
    const listed = new Set<string>();
    let answerUnknown: ((type: string) => Answering) | undefined;
    const answering = (type: string): Answering | undefined =>
      answers.get(type) ?? (listed.has(type) ? undefined : answerUnknown?.(type));
    const held: Array<IncomingMessage<E>> = [];
    let holding = false;
    let flushing = false;

    const eventBuffer = options.eventBuffer ?? 1024;
    const events = new Map<string, Reader<E>>();
    let handleUnknown:
      | ((message: UnknownMessage) => Effect.Effect<unknown, unknown, Scope.Scope>)
      | undefined;

    /** What the event handlers have left to do, in order. */
    const inbox = yield* Queue.unbounded<Effect.Effect<unknown>>();
    const stopped = yield* Deferred.make<void>();
    yield* Effect.forever(Effect.flatten(Queue.take(inbox))).pipe(
      Effect.ensuring(Deferred.succeed(stopped, undefined)),
      Effect.forkScoped({ startImmediately: true }),
    );

    let ended: { readonly error: E; readonly cleanly: boolean } | undefined;
    const ending = yield* Deferred.make<E>();

    const carried = (error: E) =>
      new RpcClientError({
        reason: new RpcClientDefect({ message: "The connection failed", cause: error }),
      });
    const send = (message: OutgoingMessage): Effect.Effect<void, E> =>
      Effect.suspend(() =>
        ended === undefined
          ? Effect.flatMap(wire.encode(message), transport.write)
          : Effect.fail(ended.error),
      );
    let deliverReply!: (response: FromServerEncoded) => Effect.Effect<void>;
    const clientProtocol = yield* RpcClient.Protocol.make((writeResponse, clientIds) => {
      deliverReply = (response) =>
        Effect.forEach([...clientIds], (id) => writeResponse(id, response), { discard: true });
      return Effect.succeed({
        send: (_clientId: number, message: FromClientEncoded) => {
          switch (message._tag) {
            case "Request":
              return Effect.mapError(
                send({
                  _tag: "Request",
                  id: message.id,
                  ...(message.payload as { readonly method: string; readonly payload: unknown }),
                }),
                carried,
              );
            case "Interrupt":
              return wire.cancel === undefined
                ? Effect.void
                : Effect.mapError(send(wire.cancel(message.requestId)), carried);
            default:
              return Effect.void;
          }
        },
        supportsAck: false,
        supportsTransferables: false,
        codecFor: ((schema: Schema.Top) => Schema.toCodecJson(schema)) as never,
      });
    });

    const endStreams = Effect.suspend(() => {
      if (ended === undefined) return Effect.void;
      const { cleanly, error } = ended;
      return Effect.forEach(
        events.values(),
        (reader) =>
          reader._tag === "Handler"
            ? Effect.void
            : cleanly
              ? Queue.end(reader.queue)
              : Queue.fail(reader.queue, error),
        { discard: true },
      );
    });
    const end = (outcome: { readonly error: E } | "peer" | "scope"): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (ended !== undefined) return Effect.void;
        ended =
          typeof outcome === "string"
            ? { error: options.onClosed(outcome), cleanly: true }
            : { ...outcome, cleanly: false };
        const { error } = ended;
        return Effect.gen(function* () {
          yield* Deferred.succeed(ending, error);
          yield* Queue.offer(disconnects, PEER);
          yield* deliverReply({ _tag: "ClientProtocolError", error: carried(error) });
          yield* endStreams;
          if (transport.close !== undefined) yield* transport.close;
        });
      });

    const disconnects = yield* Queue.unbounded<number>();
    let deliverAsk!: (clientId: number, request: FromClientEncoded) => Effect.Effect<void>;
    const serverProtocol = yield* RpcServer.Protocol.make((writeRequest) => {
      deliverAsk = writeRequest;
      return Effect.succeed({
        disconnects,
        send: (_clientId: number, response: FromServerEncoded) => {
          const answer = answerOf(response);
          return answer === undefined || response._tag !== "Exit"
            ? Effect.void
            : reply(response.requestId, answer);
        },
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([PEER])),
        initialMessage: Effect.succeedNone,
        supportsAck: false,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: false,
        codecFor: ((schema: Schema.Top) => Schema.toCodecJson(schema)) as never,
      });
    });
    const reply = (id: MessageId, answer: Answer): Effect.Effect<void> =>
      Effect.catch(send({ _tag: "Answer", id, answer }), (error) => end({ error }));

    const client = yield* RpcClient.make(RpcGroup.make(passThrough(REQUEST)), {
      flatten: true,
      disableTracing: true,
      generateRequestId: (() => {
        let n = 0;
        return () => {
          n += 1;
          return RequestId(options.requestId === undefined ? n : options.requestId(n));
        };
      })(),
    }).pipe(Effect.provideService(RpcClient.Protocol, clientProtocol));
    const ask = client as unknown as (
      tag: string,
      payload: unknown,
    ) => Effect.Effect<unknown, RpcClientError>;

    const crashed =
      ({ type }: Omit<Ask, "key">, _tag: "AskCrashed" | "UnsendableAnswer") =>
      (cause: unknown): Effect.Effect<Answer> =>
        Effect.as(report({ _tag, type, cause }), { _tag: "HandlerCrashed" });
    const refused = (
      ask: Omit<Ask, "key">,
      { code, message, data }: AskRefused,
    ): Effect.Effect<Answer> => {
      const failure: Answer = {
        _tag: "Failure",
        ...(code === undefined ? {} : { code }),
        message,
      };
      return data === undefined
        ? Effect.succeed(failure)
        : jsonOf(data).pipe(
            Effect.map((data): Answer => ({ ...failure, data })),
            Effect.catch((cause) =>
              Effect.as(report({ _tag: "UnsendableRefusalData", type: ask.type, cause }), failure),
            ),
          );
    };
    const answer =
      <R>(ask: Omit<Ask, "key">, handler: (input: any) => Effect.Effect<unknown, unknown, R>) =>
      (body: unknown): Effect.Effect<Answer, never, R> =>
        Effect.matchEffect(
          decode(ask.input, ask.type, body, ({ cause }) => String(cause)),
          {
            onFailure: (message) => Effect.succeed<Answer>({ _tag: "InvalidPayload", message }),
            onSuccess: (input) =>
              Effect.suspend(() => handler(input)).pipe(
                Effect.flatMap((value) =>
                  ask.output === undefined
                    ? Effect.succeed<unknown>(null)
                    : encode(ask.output, ask.type, value, ({ cause }) => cause),
                ),
                Effect.map((value): Answer => ({ _tag: "Success", value })),
                Effect.catch((error) =>
                  error instanceof AskRefused
                    ? refused(ask, error)
                    : crashed(ask, "UnsendableAnswer")(error),
                ),
                Effect.catchDefect(crashed(ask, "AskCrashed")),
              ),
          },
        );
    /** The code of a refusal, on the span of its ask. */
    const noteCode = ({ code }: AskRefused) =>
      Effect.contextWith((context: Context.Context<any>) =>
        Effect.sync(() => {
          if (code === undefined) return;
          Telemetry.annotate(context, "rpc.response.status_code", String(code));
        }),
      );
    const cancellable = <R>(answering: Effect.Effect<Answer, never, R>) =>
      Rpc.uninterruptible(
        Effect.catchCauseIf(
          Effect.interruptible(answering),
          (cause) => Context.getOrUndefined(Cause.annotations(cause), ClientAbort) === true,
          () => Effect.succeed<Answer>({ _tag: "Cancelled" }),
        ),
      );
    let serving = false;
    const serve = Effect.gen(function* () {
      if (serving || (answers.size === 0 && answerUnknown === undefined)) return;
      serving = true;
      const group = RpcGroup.make(passThrough(ASK));
      const handlers = yield* group.toHandlers({
        [ASK]: ({ method, payload }: { readonly method: string; readonly payload: unknown }) =>
          cancellable(
            answering(method)?.(payload) ?? Effect.succeed<Answer>({ _tag: "MethodNotFound" }),
          ),
      } as never);
      yield* RpcServer.make(group, {
        disableTracing: true,
        disableFatalDefects: true,
        concurrency: "unbounded",
      }).pipe(
        Effect.provideContext(handlers as never),
        Effect.provideService(RpcServer.Protocol, serverProtocol),
        Effect.forkIn(askScope),
      );
    }).pipe(Effect.provideContext(context));

    type Handler = Extract<Reader<E>, { _tag: "Handler" }>;
    const handling = (type: string, handle: Handler["handle"], value: unknown) =>
      Effect.catchCause(Effect.scoped(Effect.suspend(() => handle(value))), (cause) =>
        report({ _tag: "EventHandlerFailed", type, cause: Cause.squash(cause) }),
      );
    const enqueue = (type: string, handle: Handler["handle"], value: unknown) =>
      Queue.sizeUnsafe(inbox) < eventBuffer
        ? Effect.asVoid(Queue.offer(inbox, handling(type, handle, value)))
        : Effect.fail(options.onOverflow(type));

    const onEvent = (method: string, payload: unknown): Effect.Effect<void, E> => {
      const event = events.get(method);
      if (event === undefined) {
        return handleUnknown === undefined
          ? Effect.void
          : enqueue(method, handleUnknown, { type: method, payload: payload ?? null });
      }
      return Effect.matchEffect(
        decode(event.input, method, payload, (invalid) => invalid),
        {
          onFailure: (invalid) =>
            options.skipInvalidEvents === true || event._tag === "Handler"
              ? report({
                  _tag: "InvalidEvent",
                  type: method,
                  error: onInvalid(invalid),
                  cause: invalid.cause,
                })
              : Queue.fail(event.queue, onInvalid(invalid)),
          onSuccess: (value): Effect.Effect<unknown, E> => {
            if (event._tag === "Handler") return enqueue(method, event.handle, value);
            if (!Queue.isFullUnsafe(event.queue)) return Queue.offer(event.queue, value);
            const error = options.onOverflow(method);
            return options.closeOnOverflow === true
              ? Effect.fail(error)
              : Queue.fail(event.queue, error);
          },
        },
      ).pipe(Effect.asVoid);
    };

    const dispatch = (message: IncomingMessage<E>): Effect.Effect<void, E> => {
      switch (message._tag) {
        case "Reply":
          return deliverReply({
            _tag: "Exit",
            requestId: message.id,
            exit: { _tag: "Success", value: message.reply },
          });
        case "Request":
          return answering(message.method) !== undefined
            ? deliverAsk(PEER, {
                _tag: "Request",
                id: message.id,
                tag: ASK,
                payload: { method: message.method, payload: message.payload ?? null },
                headers: [],
              })
            : reply(message.id, { _tag: "MethodNotFound" });
        case "Notification":
          return onEvent(message.method, message.payload);
        case "Cancel":
          return serving
            ? deliverAsk(PEER, { _tag: "Interrupt", requestId: message.id })
            : Effect.void;
        case "Unreadable":
          return message.skipped === undefined
            ? deliverReply({ _tag: "ClientProtocolError", error: carried(message.error) })
            : report({ _tag: "Unreadable", error: message.error, skipped: message.skipped });
      }
    };

    /** {@link dispatch}, unless the message has to wait for `handle`. */
    const receive = (message: IncomingMessage<E>): Effect.Effect<void, E> => {
      if (!holding) return dispatch(message);
      if (message._tag === "Cancel") {
        const index = held.findIndex((ask) => ask._tag === "Request" && ask.id === message.id);
        if (index === -1) return dispatch(message);
        held.splice(index, 1);
        return reply(message.id, { _tag: "Cancelled" });
      }
      if (message._tag !== "Request" && message._tag !== "Notification") return dispatch(message);
      const bound =
        message._tag === "Request"
          ? answering(message.method) !== undefined
          : events.has(message.method) || handleUnknown !== undefined;
      if (bound && !flushing) return dispatch(message);
      if (held.length >= eventBuffer) return Effect.fail(options.onOverflow(message.method));
      held.push(message);
      return Effect.void;
    };

    const flush = Effect.gen(function* () {
      for (let message = held.shift(); message !== undefined; message = held.shift()) {
        if (ended !== undefined && message._tag === "Request") continue;
        yield* Effect.catch(dispatch(message), (error) => end({ error }));
      }
      holding = false;
      flushing = false;
    }).pipe(Effect.provideContext(context));

    const bindEvent = (event: Event, handle: Handler["handle"] | undefined) =>
      Effect.gen(function* () {
        const { type, input } = event;
        const queue = yield* Queue.bounded<unknown, E | Cause.Done>(eventBuffer);
        yield* Effect.sync(() => {
          const before = events.get(type);
          if (handle === undefined) {
            events.set(type, { ...(before ?? { _tag: "Stream", queue }), input });
            return;
          }
          const reader: Handler = { _tag: "Handler", input, handle };
          events.set(type, reader);
          if (before?._tag !== "Stream") return;
          let waiting = Queue.takeUnsafe(before.queue);
          while (waiting !== undefined && Exit.isSuccess(waiting)) {
            Queue.offerUnsafe(inbox, handling(type, handle, waiting.value));
            waiting = Queue.takeUnsafe(before.queue);
          }
          Queue.endUnsafe(before.queue);
        });
      });

    const bind = <R>(bindings: Bindings<R>): Effect.Effect<void, never, R> =>
      Effect.contextWith((bound: Context.Context<R>) =>
        Effect.gen(function* () {
          const flushes = holding && !flushing;
          if (flushes) flushing = true;
          for (const event of bindings.events ?? []) {
            const handler = bindings.onEvent?.[event.type];
            yield* bindEvent(event, handler && ((input) => inContext(handler(input), bound)));
          }
          const { onUnknownAsk, onUnknownEvent } = bindings;
          if (onUnknownEvent !== undefined) {
            handleUnknown = (message) => inContext(onUnknownEvent(message), bound);
          }
          if (onUnknownAsk !== undefined) {
            answerUnknown = (type) =>
              answer({ type, input: Lite.Unknown, output: Lite.Unknown }, (payload) =>
                inContext(onUnknownAsk({ type, payload }), bound).pipe(
                  Effect.flatMap((value) => jsonOf(value ?? null)),
                ),
              );
          }
          for (const ask of bindings.asks ?? []) {
            listed.add(ask.type);
            const handler = bindings.handlers?.[ask.key];
            if (handler === undefined) continue;
            const noted = (input: any) =>
              Effect.tapError(
                Effect.suspend(() => handler(input)),
                noteCode,
              );
            const handle = inSpan(ask, noted) ?? handler;
            answers.set(
              ask.type,
              answer(ask, (input) => inContext(handle(input), bound)),
            );
          }
          yield* serve;
          if (flushes) yield* flush;
          yield* endStreams;
        }),
      ).pipe(Effect.uninterruptible);

    // Finalizers run in reverse, so this one runs while the client still delivers failures.
    yield* Effect.addFinalizer(() => end("scope"));

    yield* bind(options);
    holding = options.holdUntilHandled === true;

    yield* Effect.gen(function* () {
      while (true) {
        for (const frame of yield* transport.pull) {
          for (const message of yield* wire.decode(frame)) yield* receive(message);
        }
      }
    }).pipe(
      Effect.catch((error: E | Cause.Done) => end(Cause.isDone(error) ? "peer" : { error })),
      Effect.forkScoped,
    );

    const drained = Effect.suspend(() => {
      const reached = Deferred.makeUnsafe<void>();
      return Effect.andThen(
        Queue.offer(inbox, Deferred.succeed(reached, undefined)),
        Effect.raceFirst(Deferred.await(reached), Deferred.await(stopped)),
      );
    });

    return {
      request: (method, payload) =>
        Effect.suspend(() =>
          ended !== undefined
            ? Effect.fail(ended.error)
            : ask(REQUEST, { method, payload }).pipe(
                Effect.mapError(
                  (error) =>
                    (error as RpcClientError & { reason: RpcClientDefect }).reason.cause as E,
                ),
                Effect.catchDefect((cause) =>
                  Effect.fail(onInvalid({ type: method, body: undefined, cause })),
                ),
              ),
        ) as never,
      notify: (method, payload) => send({ _tag: "Notification", method, payload }),
      events: (method) => {
        const event = events.get(method);
        return event?._tag === "Stream"
          ? Stream.fromQueue(event.queue)
          : Stream.fail(
              onInvalid({
                type: method,
                body: undefined,
                cause:
                  event === undefined
                    ? "not an event of this connection"
                    : "a handler reads this event",
              }),
            );
      },
      drained,
      closed: Effect.tap(Deferred.await(ending), drained),
      handle: bind,
      invalid: onInvalid,
    } satisfies Connection<E>;
  });

//#endregion

//#region Operations

/** What the generated operations of one connection share. */
export interface Protocol<Id, E> {
  /** The service a `connect` layer provides. */
  readonly connection: Context.Key<Id, Connection<E>>;
  /** The failure for a refusal that matches none of the operation's errors. */
  readonly refused: (refusal: {
    readonly type: string;
    readonly code: number | undefined;
    readonly message: string;
    readonly body: unknown;
  }) => E;
  /** The failure for a request with no reply in time. */
  readonly timedOut: (type: string) => E;
  /** How long a request waits, unless its operation says otherwise. */
  readonly timeout?: Duration.Input;
}

interface OperationConfig<Id, E> extends Traced {
  readonly protocol: Protocol<Id, E>;
  readonly type: string;
  readonly input: SchemaLike;
}

export interface RequestConfig<Id, E> extends OperationConfig<Id, E> {
  readonly output: SchemaLike;
  readonly errors: ReadonlyArray<ErrorClass>;
  readonly timeout?: Duration.Input;
}

const once = <A>(make: () => A): (() => A) => {
  let made: { readonly value: A } | undefined;
  return () => (made ??= { value: make() }).value;
};

const messageOf = (error: unknown): { readonly code?: number; readonly message: string } => {
  if (typeof error === "string") return { message: error };
  const { code, message } = (error ?? {}) as {
    readonly code?: unknown;
    readonly message?: unknown;
  };
  return {
    ...(typeof code === "number" ? { code } : {}),
    message: typeof message === "string" ? message : "refused with no message",
  };
};

/** A generated operation, each call in its span. */
const operation = (
  config: () => OperationConfig<any, any>,
  send: (input: unknown) => Effect.Effect<unknown, any, any>,
) => {
  const traced = once(() => inSpan(config(), send));
  const call = (input: unknown): Effect.Effect<unknown, any, any> => {
    const run = traced();
    return run === undefined ? send(input) : run(input, Telemetry.captureCallSite(call));
  };
  return call;
};

/** A generated operation that sends a request and returns the reply to it. */
export const request = (config: () => RequestConfig<any, any>): any => {
  const get = once(config);
  const send = (input: unknown) => {
    const { protocol, type, output, errors, timeout = protocol.timeout } = get();
    const call = Effect.flatMap(protocol.connection, (connection) =>
      encode(get().input, type, input, connection.invalid).pipe(
        Effect.flatMap((payload) => connection.request(type, payload)),
        Effect.flatMap((reply) => {
          if (reply._tag === "Success") {
            return decode(output, type, reply.value, connection.invalid);
          }
          const refusal = messageOf(reply.error);
          return Effect.fail(
            matchTypedError(errors, 0, [refusal], { body: reply.error }) ??
              protocol.refused({
                type,
                code: refusal.code,
                message: refusal.message,
                body: reply.error,
              }),
          );
        }),
      ),
    );
    return timeout === undefined
      ? call
      : Effect.timeoutOrElse(call, {
          duration: timeout,
          orElse: () => Effect.fail(protocol.timedOut(type)),
        });
  };
  return operation(get, send);
};

/** A generated operation that sends a message the peer does not answer. */
export const notify = (config: () => OperationConfig<any, any>): any => {
  const get = once(config);
  const send = (input: unknown) =>
    Effect.flatMap(get().protocol.connection, (connection) =>
      Effect.flatMap(encode(get().input, get().type, input, connection.invalid), (payload) =>
        connection.notify(get().type, payload),
      ),
    );
  return operation(get, send);
};

/** A generated module's list of the messages the peer sends, built on first use. */
export const messages = <A extends Event>(list: () => ReadonlyArray<A>): (() => ReadonlyArray<A>) =>
  once(list);

/** A generated operation that streams the peer's messages of one type. */
export const events = (config: () => OperationConfig<any, any>): any => {
  const get = once(config);
  return () =>
    Stream.unwrap(
      Effect.map(get().protocol.connection, (connection) => connection.events(get().type)),
    );
};

//#endregion

//#region JSON-RPC

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is MessageId =>
  typeof value === "string" || typeof value === "number";

/** How a protocol on JSON-RPC cancels a request. JSON-RPC itself has no way to. */
export interface JsonRpcCancellation {
  /** The notification that cancels a request, for example `$/cancelRequest`. */
  readonly method: string;
  /** The member of its params that names the request. */
  readonly idParam: string;
  /** The error code that answers a cancelled request. @default -32800 */
  readonly code?: number;
}

const jsonRpcAnswer = (answer: Answer, cancellation: JsonRpcCancellation | undefined) => {
  switch (answer._tag) {
    case "Success":
      return { result: answer.value };
    case "Failure":
      return {
        error: { code: answer.code ?? -32603, message: answer.message, data: answer.data },
      };
    case "MethodNotFound":
      return { error: { code: -32601, message: "Method not found" } };
    case "InvalidPayload":
      return { error: { code: -32602, message: `Invalid params: ${answer.message}` } };
    case "HandlerCrashed":
      return { error: { code: -32603, message: "Internal error" } };
    case "Cancelled":
      return { error: { code: cancellation?.code ?? -32800, message: "Request cancelled" } };
  }
};

/**
 * JSON-RPC 2.0, one message or batch in each frame. A request's `error` schema
 * reads the peer's `{ code, message, data? }`, and an ask's writes ours.
 */
export const jsonRpc = <E>(options: {
  /** The failure for a frame that is not JSON-RPC, or a message that is not JSON. */
  readonly onUnreadable: (unreadable: { readonly body: unknown; readonly cause: unknown }) => E;
  /** Cancels requests in both directions. Without it, an interrupted request is only forgotten. */
  readonly cancellation?: JsonRpcCancellation;
  /**
   * A frame that can't be read, or an error with no id, is skipped and goes to
   * {@link OpenOptions.onProblem}, so a request it was meant for keeps waiting.
   * @default false: it fails the waiting requests
   */
  readonly surviveUnreadable?: boolean;
}): Wire<E> => {
  const { cancellation } = options;
  const unreadable = (body: unknown, cause: unknown, why: string): IncomingMessage<E> => ({
    _tag: "Unreadable",
    error: options.onUnreadable({ body, cause }),
    ...(options.surviveUnreadable === true ? { skipped: why } : {}),
  });
  const decodeOne = (message: unknown): IncomingMessage<E> => {
    if (isObject(message)) {
      const { id, method } = message;
      if (typeof method === "string") {
        if (!isId(id) && method === cancellation?.method && isObject(message.params)) {
          const cancelled = message.params[cancellation.idParam];
          if (isId(cancelled)) return { _tag: "Cancel", id: cancelled };
        }
        return isId(id)
          ? { _tag: "Request", id, method, payload: message.params }
          : { _tag: "Notification", method, payload: message.params };
      }
      if (isId(id) && message.error !== undefined) {
        return { _tag: "Reply", id, reply: { _tag: "Failure", error: message.error } };
      }
      if (isId(id) && "result" in message) {
        return { _tag: "Reply", id, reply: { _tag: "Success", value: message.result } };
      }
    }
    const cause = "not a JSON-RPC message";
    return unreadable(
      message,
      cause,
      isObject(message) && isObject(message.error) && typeof message.error.code === "number"
        ? `an error without a request id, code ${message.error.code}`
        : cause,
    );
  };
  return {
    encode: (message) => {
      const body =
        message._tag === "Answer"
          ? { id: message.id, ...jsonRpcAnswer(message.answer, cancellation) }
          : {
              ...(message._tag === "Request" ? { id: message.id } : {}),
              method: message.method,
              ...(message.payload === null ? {} : { params: message.payload }),
            };
      return Effect.try({
        try: () => JSON.stringify({ jsonrpc: "2.0", ...body }),
        catch: (cause) => options.onUnreadable({ body, cause }),
      });
    },
    decode: (frame) => {
      const text = typeof frame === "string" ? frame : new TextDecoder().decode(frame);
      return Effect.try({ try: () => JSON.parse(text) as unknown, catch: (cause) => cause }).pipe(
        Effect.match({
          onFailure: (cause): ReadonlyArray<IncomingMessage<E>> => [
            unreadable(text, cause, `not JSON, ${text.length} characters`),
          ],
          onSuccess: (json) =>
            Array.isArray(json) && json.length > 0 ? json.map(decodeOne) : [decodeOne(json)],
        }),
      );
    },
    ...(cancellation === undefined
      ? {}
      : {
          cancel: (id: MessageId): OutgoingMessage => ({
            _tag: "Notification",
            method: cancellation.method,
            payload: { [cancellation.idParam]: id },
          }),
        }),
  };
};

//#endregion

//#region Typed JSON

/** A JSON message as the peer sent it. */
export type TypedMessage = { readonly type: string } & Readonly<Record<string, any>>;

export interface TypedJsonOptions<E> {
  /** Sorts a message from the peer into a reply, an event or an ask. */
  readonly read: (message: TypedMessage) => Effect.Effect<ReadonlyArray<IncomingMessage<E>>, E>;
  /** Reads a binary frame. Without it, a binary frame is JSON in UTF-8. */
  readonly readBinary?: (bytes: Uint8Array) => Effect.Effect<ReadonlyArray<IncomingMessage<E>>, E>;
  /** What to send when it is not the message's fields and `type`: another object, or bytes. */
  readonly write?: (message: OutgoingMessage) => object | undefined;
  /** Requests carry their `id`. */
  readonly ids?: boolean;
  /** A frame that can't be read fails the waiting requests only. @default false: it ends the connection */
  readonly surviveUnreadable?: boolean;
  /** The failure for a frame that is not a JSON object with a `type`, or a message that is not JSON. */
  readonly onUnreadable: (unreadable: { readonly body: unknown; readonly cause: unknown }) => E;
}

/** JSON objects named by their `type`, one in each text frame. */
export const typedJson = <E>(options: TypedJsonOptions<E>): Wire<E> => {
  const { onUnreadable } = options;
  const decoder = new TextDecoder();
  return {
    encode: (message) =>
      Effect.suspend((): Effect.Effect<Frame, E> => {
        const body =
          options.write?.(message) ??
          (message._tag === "Answer"
            ? undefined
            : {
                ...(message.payload as object | null),
                type: message.method,
                ...(message._tag === "Request" && options.ids === true ? { id: message.id } : {}),
              });
        if (body === undefined) {
          return Effect.fail(onUnreadable({ body, cause: "this connection has no answers" }));
        }
        return body instanceof Uint8Array
          ? Effect.succeed(body)
          : Effect.try({
              try: () => JSON.stringify(body),
              catch: (cause) => onUnreadable({ body: undefined, cause }),
            });
      }),
    decode: (frame) => {
      if (typeof frame !== "string" && options.readBinary !== undefined) {
        return options.readBinary(frame);
      }
      const text = typeof frame === "string" ? frame : decoder.decode(frame);
      const unreadable = (cause: unknown) => {
        const error = onUnreadable({ body: text, cause });
        return options.surviveUnreadable === true
          ? Effect.succeed<ReadonlyArray<IncomingMessage<E>>>([{ _tag: "Unreadable", error }])
          : Effect.fail(error);
      };
      return Effect.matchEffect(
        Effect.try({ try: () => JSON.parse(text) as unknown, catch: (cause) => cause }),
        {
          onFailure: unreadable,
          onSuccess: (json) =>
            isObject(json) && typeof json.type === "string"
              ? options.read(json as TypedMessage)
              : unreadable("not a JSON object with a `type`"),
        },
      );
    },
  };
};

//#endregion
