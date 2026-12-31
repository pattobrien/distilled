import { fromSocket } from "@distilled.cloud/core/jsonrpc-peer";
import { unwrapRedactedDeep } from "@distilled.cloud/core/plain-values";
import type {
  CallProtocol,
  DeclaredError,
  ErrorOf,
  Operation,
} from "@distilled.cloud/core/protocol";
import {
  InvalidInput,
  mapKeys,
  mapsVerbatim,
  matchTypedError,
  unsendable,
} from "@distilled.cloud/core/protocol-http";
import { validateSuccess } from "@distilled.cloud/core/protocol-rest";
import { SdkError } from "@distilled.cloud/core/sdk-error";
import { redactPlain } from "@distilled.cloud/core/sensitive";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Pull from "effect/Pull";
import type * as AST from "effect/SchemaAST";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { HerdrConnection } from "./connection.ts";
import {
  HerdrConnectFailed,
  HerdrConnectionClosed,
  HerdrIdMismatch,
  HerdrParseError,
  type HerdrServiceError,
  HerdrWriteFailed,
  UnknownHerdrError,
} from "./errors.ts";
import { eventStreamMember } from "./traits.ts";

export { type Connection, HerdrConnection } from "./connection.ts";

const MAX_REQUEST_BYTES = 1024 * 1024;

const noMethod = /*@__PURE__*/ new SdkError({ message: "a herdr operation without a method" });
const noStream = /*@__PURE__*/ new SdkError({ message: "a held herdr operation without a stream" });

const encoder = /*@__PURE__*/ new TextEncoder();

type Json = Readonly<Record<string, unknown>>;

type Lines = Effect.Effect<string, HerdrConnectionClosed>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const encode = (ast: AST.AST, value: unknown): unknown => {
  const plain = unwrapRedactedDeep(value);
  return mapsVerbatim(ast, "encode") ? plain : mapKeys(ast, plain, "encode");
};

const requestLine = (operation: Operation, method: string, id: string, input: unknown) =>
  Effect.gen(function* () {
    const line = yield* Effect.try({
      try: () => JSON.stringify({ id, method, params: encode(operation.inputAst, input) }),
      catch: unsendable,
    });
    const { length } = encoder.encode(line);
    if (length > MAX_REQUEST_BYTES) {
      return yield* new InvalidInput({
        member: "input",
        message: `the ${method} request is ${length} bytes, and herdr reads at most ${MAX_REQUEST_BYTES}`,
      });
    }
    return `${line}\n`;
  });

const linesOf = (socket: Socket.Socket, method: string) =>
  Effect.gen(function* () {
    const closed = (reason: string, cause: unknown) =>
      new HerdrConnectionClosed({
        message: `the ${method} connection ended: ${reason}`,
        method,
        cause,
      });
    const pull = yield* Stream.toPull(
      fromSocket(socket).incoming.pipe(
        Stream.mapError(({ message, cause }) => closed(message, cause)),
      ),
    );
    const reading = yield* Semaphore.make(1);
    const buffered: Array<string> = [];
    const line: Lines = Effect.suspend(() => {
      const next = buffered.shift();
      return next === undefined ? Effect.flatMap(fill, () => line) : Effect.succeed(next);
    });
    const fill = Effect.uninterruptibleMask((restore) =>
      pull.pipe(
        Pull.catchDone(() => Effect.fail(closed("the socket ended", undefined))),
        restore,
        Effect.map((lines) => {
          for (const received of lines) buffered.push(received);
        }),
      ),
    );
    return reading.withPermit(line);
  });

const parse = (ast: AST.AST, line: string) =>
  Effect.gen(function* () {
    const message = yield* Effect.try({
      try: (): unknown => JSON.parse(line),
      catch: () => new HerdrParseError({ body: redactPlain(ast, line), cause: "not JSON" }),
    });
    if (isObject(message)) return message;
    return yield* new HerdrParseError({ body: redactPlain(ast, line), cause: "not a JSON object" });
  });

const failureOf = (
  operation: Operation,
  method: string,
  { error }: Json,
): DeclaredError | UnknownHerdrError | undefined => {
  if (!isObject(error)) return undefined;
  const { code, message } = error;
  if (typeof code !== "string" || typeof message !== "string") return undefined;
  return (
    matchTypedError(operation.errors, 0, [{ message }], { body: { code, message } }) ??
    new UnknownHerdrError({ method, code, message })
  );
};

const resultOf = (operation: Operation, method: string, id: string, line: string) =>
  Effect.gen(function* () {
    const message = yield* parse(operation.outputAst, line);
    const { id: received, result } = message;
    const failure = failureOf(operation, method, message);
    const outcome =
      failure !== undefined
        ? Effect.fail(failure)
        : isObject(result)
          ? Effect.succeed(result)
          : undefined;
    if (typeof received !== "string" || outcome === undefined) {
      return yield* new HerdrParseError({
        body: redactPlain(operation.outputAst, message),
        cause: "neither a result nor an error",
      });
    }
    if (received !== id && (failure === undefined || received !== "")) {
      return yield* new HerdrIdMismatch({
        message: `herdr answered ${method} with another request's id`,
        method,
        sent: id,
        received,
      });
    }
    return yield* outcome;
  });

const checked = (ast: AST.AST, value: Json, body: Json) =>
  validateSuccess(ast, { value, body, nonJson: false }, (info) => new HerdrParseError(info));

const decode = (ast: AST.AST, body: Json): Json => {
  const value = mapKeys(ast, body, "decode");
  return isObject(value) ? value : body;
};

const eventsOf = (operation: Operation, method: string, event: AST.AST, lines: Lines) =>
  Stream.fromEffectRepeat(
    Effect.gen(function* () {
      const message = yield* parse(event, yield* lines);
      const failure = failureOf(operation, method, message);
      if (failure !== undefined) return yield* Effect.fail(failure);
      return yield* checked(event, decode(event, message), message);
    }),
  );

const request = (operation: Operation, method: string, input: unknown) =>
  Effect.gen(function* () {
    const id = globalThis.crypto.randomUUID();
    const line = yield* requestLine(operation, method, id, input);
    const connection = yield* HerdrConnection;
    const socket = yield* connection.socket;
    const reader = yield* Effect.mapError(
      socket.reader,
      (cause) =>
        new HerdrConnectFailed({
          message: `could not connect to herdr at ${connection.socketPath}`,
          socketPath: connection.socketPath,
          cause,
        }),
    );
    const writer = yield* socket.writer;
    yield* Effect.mapError(
      writer.write(line),
      (cause) =>
        new HerdrWriteFailed({ message: `could not send the ${method} request`, method, cause }),
    );
    const lines = yield* linesOf(
      Socket.make({ reader: Effect.succeed(reader), writer: Effect.succeed(writer) }),
      method,
    );
    return { lines, result: yield* resultOf(operation, method, id, yield* lines) };
  });

const call = (operation: Operation, input: unknown) =>
  Effect.scoped(
    Effect.gen(function* () {
      const method = operation.config.operationName;
      if (method === undefined) return yield* noMethod;
      const { result } = yield* request(operation, method, input);
      return yield* checked(operation.outputAst, decode(operation.outputAst, result), result);
    }),
  );

const releasedOnFailure = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(yield* Scope.Scope);
      return yield* restore(Effect.provideService(effect, Scope.Scope, scope)).pipe(
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void)),
      );
    }),
  );

const hold = (operation: Operation, input: unknown) =>
  releasedOnFailure(
    Effect.gen(function* () {
      const method = operation.config.operationName;
      if (method === undefined) return yield* noMethod;
      const member = eventStreamMember(operation.outputAst);
      if (member === undefined) return yield* noStream;
      const { lines, result } = yield* request(operation, method, input);
      const events = eventsOf(operation, method, member.event, lines);
      return yield* checked(
        operation.outputAst,
        { ...decode(operation.outputAst, result), [member.name]: events },
        result,
      );
    }),
  );

export const HerdrProtocol = { call } satisfies CallProtocol<unknown, unknown>;

export const HerdrStreamProtocol = { call: hold } satisfies CallProtocol<unknown, unknown>;

export type HerdrProtocolError =
  | ErrorOf<typeof HerdrProtocol>
  | ErrorOf<typeof HerdrStreamProtocol>;

export type HerdrOpError = HerdrServiceError | HerdrProtocolError;
