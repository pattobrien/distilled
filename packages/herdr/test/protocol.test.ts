import * as API from "@distilled.cloud/core/api";
import * as Category from "@distilled.cloud/core/category";
import { SensitiveValue } from "@distilled.cloud/core/protocol-rest";
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import * as S from "@distilled.cloud/core/schema-lite";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Redacted from "effect/Redacted";
import type { Codec } from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import {
  HerdrConnection,
  type HerdrOpError,
  HerdrProtocol,
  HerdrServiceErrors,
  HerdrStreamProtocol,
} from "../src/index.ts";
import { applyErrorMatchers, EventStream } from "../src/traits.ts";
import { type Client, scriptedServer } from "./server.ts";

class NoteNotFound
  extends /*@__PURE__*/ applyErrorMatchers(
    S.TaggedError<NoteNotFound>()("NoteNotFound", { message: S.String }).pipe(
      Category.withNotFoundError,
    ),
    [{ body: { "/code": "note_not_found" } }],
  ) {}

const readNote = API.makeCall(() => ({
  input: S.Struct({ name: S.String }),
  output: S.Struct({ type: S.Literal("note"), text: S.String }),
  errors: [NoteNotFound],
  serviceErrors: HerdrServiceErrors,
  protocol: HerdrProtocol,
  operationName: "note.read",
}));

interface Secret {
  readonly type: "secret";
  readonly value: string | Redacted.Redacted<string>;
}
const Secret: Codec<Secret> = S.Struct({
  type: S.Literal("secret"),
  value: S.String.pipe(SensitiveValue()),
});

const readSecret = API.makeCall(() => ({
  input: S.Struct({}),
  output: Secret,
  serviceErrors: HerdrServiceErrors,
  protocol: HerdrProtocol,
  operationName: "secret.read",
}));

interface NoteEvent {
  readonly event: "changed";
  readonly data: { readonly revision: number };
}
const NoteEvent: Codec<NoteEvent> = S.Struct({
  event: S.Literal("changed"),
  data: S.Struct({ revision: S.Number }),
});

type FollowError = NoteNotFound | HerdrOpError;

interface Following {
  readonly type: "following";
  readonly events: Stream.Stream<NoteEvent, FollowError>;
}
const Following: Codec<Following> = S.Struct({
  type: S.Literal("following"),
  events: EventStream(NoteEvent),
});

const followNote = API.makeCall(() => ({
  input: S.Struct({ name: S.String }),
  output: Following,
  errors: [NoteNotFound],
  serviceErrors: HerdrServiceErrors,
  protocol: HerdrStreamProtocol,
  operationName: "note.follow",
}));

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(Effect.timeout(effect, "5 seconds")));

const changed = (revision: number): NoteEvent => ({ event: "changed", data: { revision } });

const revisions = (events: Iterable<NoteEvent>): ReadonlyArray<number> =>
  Array.from(events, ({ data }) => data.revision);

const answered = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  answer: (client: Client) => Effect.Effect<unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* scriptedServer;
    const call = yield* Effect.forkScoped(server.provide(effect));
    const client = yield* server.next;
    yield* answer(client);
    return { server, client, exit: yield* Fiber.await(call) };
  });

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isSuccess(exit) ? undefined : exit.cause.reasons.find((r) => r._tag === "Fail")?.error;

describe("a call", () => {
  test("sends one line on its own connection and closes it after the reply", () =>
    run(
      Effect.gen(function* () {
        const server = yield* scriptedServer;
        const calls = yield* Effect.forkScoped(
          server.provide(
            Effect.forEach(["a", "b"], (name) => readNote({ name }), { concurrency: 2 }),
          ),
        );
        const clients = [yield* server.next, yield* server.next];
        for (const { id, request, send } of clients.toReversed()) {
          expect(request).toMatchObject({ id, method: "note.read" });
          yield* send({ id, result: { type: "note", text: JSON.stringify(request.params) } });
        }
        expect(yield* Fiber.join(calls)).toEqual([
          { type: "note", text: '{"name":"a"}' },
          { type: "note", text: '{"name":"b"}' },
        ]);
        for (const { closed } of clients) yield* closed;
        expect(server.connections()).toBe(2);
      }),
    ));

  test("reads a reply that arrives in pieces", () =>
    run(
      Effect.gen(function* () {
        const { exit } = yield* answered(readNote({ name: "a" }), ({ id, write }) =>
          Effect.gen(function* () {
            const line = Buffer.from(
              `${JSON.stringify({ id, result: { type: "note", text: "naïve 🐑" } })}\n`,
            );
            for (const byte of line) yield* write(Uint8Array.of(byte));
          }),
        );
        expect(exit).toEqual(Exit.succeed({ type: "note", text: "naïve 🐑" }));
      }),
    ));

  test.each<{
    readonly reply: string;
    readonly answer: (client: Client) => Effect.Effect<unknown>;
    readonly error: object;
  }>([
    {
      reply: "a declared code",
      answer: ({ id, send }) => send({ id, error: { code: "note_not_found", message: "gone" } }),
      error: { _tag: "NoteNotFound", message: "gone" },
    },
    {
      reply: "a code every method has",
      answer: ({ id, send }) => send({ id, error: { code: "server_unavailable", message: "bye" } }),
      error: { _tag: "ServerUnavailable", message: "bye" },
    },
    {
      reply: "an error herdr could not correlate",
      answer: ({ send }) => send({ id: "", error: { code: "invalid_request", message: "no" } }),
      error: { _tag: "InvalidRequest", message: "no" },
    },
    {
      reply: "an unknown code",
      answer: ({ id, send }) => send({ id, error: { code: "new_code", message: "what" } }),
      error: { _tag: "UnknownHerdrError", method: "note.read", code: "new_code", message: "what" },
    },
    {
      reply: "another request's id",
      answer: ({ send }) => send({ id: "other", result: { type: "note", text: "" } }),
      error: { _tag: "HerdrIdMismatch", received: "other" },
    },
    {
      reply: "a line that is not JSON",
      answer: ({ send }) => send("nope"),
      error: { _tag: "HerdrParseError", body: "nope" },
    },
    {
      reply: "a message that is no reply",
      answer: ({ id, send }) => send({ id }),
      error: { _tag: "HerdrParseError" },
    },
    {
      reply: "nothing",
      answer: ({ close }) => close,
      error: { _tag: "HerdrConnectionClosed", method: "note.read" },
    },
    {
      reply: "half a line",
      answer: ({ close, write }) => Effect.andThen(write(Buffer.from('{"id":')), close),
      error: { _tag: "HerdrConnectionClosed", method: "note.read" },
    },
  ])("fails with a typed error on $reply", ({ answer, error }) =>
    run(
      Effect.gen(function* () {
        const { client, exit } = yield* answered(readNote({ name: "a" }), answer);
        expect(failureOf(exit)).toMatchObject(error);
        yield* client.closed;
      }),
    ),
  );

  test("fails when nothing listens on the socket", () =>
    run(
      Effect.gen(function* () {
        const server = yield* Effect.scoped(scriptedServer);
        expect(yield* Effect.flip(server.provide(readNote({ name: "a" })))).toMatchObject({
          _tag: "HerdrConnectFailed",
          socketPath: server.socketPath,
        });
      }),
    ));

  test("fails when the request cannot be written", () =>
    run(
      Effect.gen(function* () {
        const cause = new Socket.SocketError({
          reason: new Socket.SocketWriteError({ cause: "broken pipe" }),
        });
        const broken = Socket.make({
          reader: Effect.succeed({ pull: Effect.never, upgrade: () => Effect.fail(cause) }),
          writer: Effect.succeed({
            write: () => Effect.fail(cause),
            writeAll: () => Effect.fail(cause),
          }),
        });
        const failure = yield* readNote({ name: "a" }).pipe(
          Effect.provideService(HerdrConnection, {
            socketPath: "broken",
            socket: Effect.succeed(broken),
          }),
          Effect.flip,
        );
        expect(failure).toMatchObject({ _tag: "HerdrWriteFailed", method: "note.read", cause });
      }),
    ));

  test("refuses a request herdr would drop without an answer", () =>
    run(
      Effect.gen(function* () {
        const server = yield* scriptedServer;
        const failure = yield* Effect.flip(
          server.provide(readNote({ name: "a".repeat(1024 * 1024) })),
        );
        expect(failure._tag).toBe("InvalidInput");
        expect(server.connections()).toBe(0);
      }),
    ));

  test("withholds a malformed reply that can hold a secret", () =>
    run(
      Effect.gen(function* () {
        const { exit } = yield* answered(readSecret({}), ({ send }) => send('{"value":"hunter2"'));
        expect(failureOf(exit)).toMatchObject({ _tag: "HerdrParseError", body: "[REDACTED]" });
        expect(JSON.stringify(exit)).not.toContain("hunter2");
      }),
    ));

  test("closes its connection when it is interrupted", () =>
    run(
      Effect.gen(function* () {
        const server = yield* scriptedServer;
        const call = yield* Effect.forkScoped(server.provide(readNote({ name: "a" })));
        const client = yield* server.next;
        yield* Fiber.interrupt(call);
        yield* client.closed;
      }),
    ));
});

describe("a held connection", () => {
  const following = Effect.gen(function* () {
    const server = yield* scriptedServer;
    const scope = yield* Scope.fork(yield* Scope.Scope);
    const call = yield* Effect.forkScoped(
      server.provide(Effect.provideService(followNote({ name: "a" }), Scope.Scope, scope)),
    );
    const client = yield* server.next;
    return { client, scope, call };
  });

  const acknowledged = Effect.gen(function* () {
    const { call, client, scope } = yield* following;
    yield* client.send({ id: client.id, result: { type: "following" } });
    const { events } = yield* Fiber.join(call);
    return { client, events, scope };
  });

  test("delivers every event in order, whoever reads them and however they arrive", () =>
    run(
      Effect.gen(function* () {
        const { call, client } = yield* following;
        yield* client.send(
          { id: client.id, result: { type: "following" } },
          changed(1),
          changed(2),
          changed(3),
        );
        const { events, type } = yield* Fiber.join(call);
        expect(type).toBe("following");
        expect(revisions(yield* Stream.runCollect(Stream.take(events, 1)))).toEqual([1]);
        expect(revisions(yield* Stream.runCollect(Stream.take(events, 2)))).toEqual([2, 3]);
        expect(yield* Stream.runHead(events).pipe(Effect.timeout(20), Effect.flip)).toMatchObject({
          _tag: "TimeoutError",
        });
        yield* client.send(changed(4), changed(5));
        expect(revisions(yield* Stream.runCollect(Stream.take(events, 2)))).toEqual([4, 5]);
      }),
    ));

  test("gives each event to one of two readers", () =>
    run(
      Effect.gen(function* () {
        const { client, events } = yield* acknowledged;
        const readers = yield* Effect.forkScoped(
          Effect.all([Stream.runHead(events), Stream.runHead(events)], { concurrency: 2 }),
        );
        yield* client.send(changed(1), changed(2));
        const read = Arr.getSomes(yield* Fiber.join(readers));
        expect(revisions(read).toSorted()).toEqual([1, 2]);
      }),
    ));

  test("makes herdr wait for a slow reader", () =>
    run(
      Effect.gen(function* () {
        const { client, events } = yield* acknowledged;
        const sent = Array.from({ length: 20_000 }, (_, i) => i);
        const sending = yield* Effect.forkScoped(client.send(...sent.map(changed)));
        yield* Effect.sleep(50);
        expect(sending.pollUnsafe()).toBeUndefined();
        expect(revisions(yield* Stream.runCollect(Stream.take(events, sent.length)))).toEqual(sent);
        yield* Fiber.join(sending);
      }),
    ));

  test.each<{
    readonly end: string;
    readonly finish: (client: Client) => Effect.Effect<unknown>;
    readonly error: object;
  }>([
    {
      end: "herdr reports an error",
      finish: ({ id, send }) => send({ id, error: { code: "note_not_found", message: "gone" } }),
      error: { _tag: "NoteNotFound", message: "gone" },
    },
    {
      end: "herdr closes the connection",
      finish: ({ close }) => close,
      error: { _tag: "HerdrConnectionClosed", method: "note.follow" },
    },
    {
      end: "a line is malformed",
      finish: ({ send }) => send("nope"),
      error: { _tag: "HerdrParseError", body: "nope" },
    },
  ])("fails after the last event when $end", ({ error, finish }) =>
    run(
      Effect.gen(function* () {
        const { client, events } = yield* acknowledged;
        yield* client.send(changed(1));
        yield* finish(client);
        const read: Array<NoteEvent> = [];
        const failure = yield* Effect.flip(
          Stream.runForEach(events, (event) => Effect.sync(() => read.push(event))),
        );
        expect(revisions(read)).toEqual([1]);
        expect(failure).toMatchObject(error);
      }),
    ),
  );

  test("checks events the way it checks replies", () =>
    run(
      Effect.gen(function* () {
        const { client, events } = yield* acknowledged;
        yield* client.send({ event: "changed", data: { revision: "1" } });
        expect(yield* Effect.flip(Stream.runHead(events))).toMatchObject({
          _tag: "HerdrParseError",
        });
      }).pipe(Effect.provide(ResponseValidation.strict)),
    ));

  test("stays open until its scope closes", () =>
    run(
      Effect.gen(function* () {
        const { client, events, scope } = yield* acknowledged;
        const reader = yield* Effect.forkScoped(Effect.flip(Stream.runDrain(events)));
        expect(yield* client.closed.pipe(Effect.timeout(50), Effect.flip)).toMatchObject({
          _tag: "TimeoutError",
        });
        yield* Scope.close(scope, Exit.void);
        yield* client.closed;
        expect(yield* Fiber.join(reader)).toMatchObject({ _tag: "HerdrConnectionClosed" });
      }),
    ));

  test("closes at once when herdr refuses it, before its scope closes", () =>
    run(
      Effect.gen(function* () {
        const { call, client } = yield* following;
        yield* client.send({ id: client.id, error: { code: "note_not_found", message: "gone" } });
        expect(yield* Effect.flip(Fiber.join(call))).toMatchObject({ _tag: "NoteNotFound" });
        yield* client.closed;
      }),
    ));

  test("closes at once when it is interrupted before the reply", () =>
    run(
      Effect.gen(function* () {
        const { call, client } = yield* following;
        yield* Fiber.interrupt(call);
        yield* client.closed;
      }),
    ));
});
