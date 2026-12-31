import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import * as Duplex from "../src/duplex.ts";
import { SensitiveValue } from "../src/protocol-rest.ts";
import * as ResponseValidation from "../src/response-validation.ts";
import * as S from "../src/schema-lite.ts";
import * as T from "../src/trait.ts";
import { applyErrorMatchers } from "../src/trait.ts";

class PeerError extends Schema.TaggedError<PeerError>()("PeerError", {
  reason: Schema.String,
}) {}

class LoginRequired extends applyErrorMatchers(
  Schema.TaggedError<LoginRequired>()("LoginRequired", { message: Schema.String }),
  [{ code: -32000 }],
) {}

class Peer extends Context.Service<Peer, Duplex.Connection<PeerError>>()("DuplexTest/Peer") {}

const protocol: Duplex.Protocol<Peer, PeerError> = {
  connection: Peer,
  refused: ({ code, message }) => new PeerError({ reason: `refused ${code} ${message}` }),
  timedOut: (type) => new PeerError({ reason: `timed out ${type}` }),
};

const newSession = Duplex.request(() => ({
  protocol,
  type: "session/new",
  input: S.Struct({ cwd: S.String, name: S.optional(S.String) }),
  output: S.Struct({ sessionId: S.String }),
  errors: [],
}));
const prompt = Duplex.request(() => ({
  protocol,
  type: "session/prompt",
  input: S.Struct({ text: S.String, apiKey: S.optional(S.String.pipe(SensitiveValue())) }),
  output: S.Struct({ stopReason: S.String.pipe(T.Body("stop_reason")) }),
  errors: [LoginRequired],
}));
const closeSession = Duplex.request(() => ({
  protocol,
  type: "session/close",
  input: S.Struct({}),
  output: S.Struct({}),
  errors: [],
  timeout: "20 millis",
}));
const cancel = Duplex.notify(() => ({
  protocol,
  type: "session/cancel",
  input: S.Struct({ sessionId: S.String }),
}));
const Update = S.Struct({ text: S.String });
const updates = Duplex.events(() => ({ protocol, type: "session/update", input: Update }));

/** The other side: plain JSON in and out. */
const connectPeer = Effect.fn(function* (
  options: Partial<Duplex.OpenOptions<PeerError, never>> = {},
  wire: {
    readonly cancellation?: Duplex.JsonRpcCancellation;
    readonly surviveUnreadable?: boolean;
  } = {},
) {
  const sent = yield* Queue.unbounded<string>();
  const inbox = yield* Queue.unbounded<string, PeerError | Cause.Done>();
  let closes = 0;
  const connection = yield* Duplex.open({
    events: [
      { type: "session/update", input: Update },
      { type: "session/title", input: Update },
    ],
    asks: [
      {
        key: "onRequestPermission",
        type: "session/request_permission",
        input: S.Struct({ tool: S.String }),
        output: S.Struct({ optionId: S.String }),
      },
      {
        key: "onReadFile",
        type: "fs/read",
        input: S.Struct({ path: S.String }),
        output: S.Struct({ text: S.String }),
      },
    ],
    wire: Duplex.jsonRpc({
      onUnreadable: () => new PeerError({ reason: "unreadable" }),
      ...wire,
    }),
    transport: {
      pull: Effect.map(Queue.take(inbox), (frame) => [frame]),
      write: (frame) => Effect.asVoid(Queue.offer(sent, String(frame))),
      close: Effect.sync(() => {
        closes += 1;
      }),
    },
    onInvalid: ({ type }) => new PeerError({ reason: `invalid ${type}` }),
    onClosed: () => new PeerError({ reason: "closed" }),
    onOverflow: (type) => new PeerError({ reason: `overflow ${type}` }),
    ...options,
  });
  const on = <A, E>(call: Effect.Effect<A, E, Peer>) =>
    Effect.provideService(call, Peer, connection);
  return {
    connection,
    on,
    sent,
    /** The next message we sent. */
    next: Effect.map(Queue.take(sent), (text) => JSON.parse(text)),
    say: (message: object) =>
      Queue.offer(inbox, JSON.stringify({ jsonrpc: "2.0", ...message })).pipe(Effect.asVoid),
    sayText: (text: string) => Effect.asVoid(Queue.offer(inbox, text)),
    hangUp: Effect.asVoid(Queue.end(inbox)),
    drop: (reason: string) => Effect.asVoid(Queue.fail(inbox, new PeerError({ reason }))),
    closes: () => closes,
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(effect.pipe(Effect.timeout("5 seconds")));

const strict = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  scoped(Effect.provide(effect, ResponseValidation.strict));

const scoped = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  run(Effect.scoped(effect) as Effect.Effect<A, E, never>);

describe("messages", () => {
  test("a request gets the reply with its id, in any order", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        const first = yield* Effect.forkChild(on(newSession({ cwd: "/a", name: undefined })));
        const one = yield* next;
        const second = yield* Effect.forkChild(on(newSession({ cwd: "/b" })));
        const two = yield* next;
        expect([one, two]).toEqual([
          { jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/a" } },
          { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/b" } },
        ]);
        yield* say({ id: two.id, result: { sessionId: "b" } });
        yield* say({ id: one.id, result: { sessionId: "a" } });
        expect(yield* Fiber.join(first)).toEqual({ sessionId: "a" });
        expect(yield* Fiber.join(second)).toEqual({ sessionId: "b" });
      }),
    ));

  test("a request with no result accepts any result", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(on(closeSession()));
        const sent = yield* next;
        expect(sent).toEqual({ jsonrpc: "2.0", id: 1, method: "session/close" });
        yield* say({ id: sent.id, result: { ignored: true } });
        yield* Fiber.join(fiber);
      }),
    ));

  test("wire names, secrets and a missing reply follow the operation", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(
          on(prompt({ text: "hi", apiKey: Redacted.make("k") })),
        );
        const sent = yield* next;
        expect(sent.params).toEqual({ text: "hi", apiKey: "k" });
        yield* say({ id: sent.id, result: { stop_reason: "end" } });
        expect(yield* Fiber.join(fiber)).toEqual({ stopReason: "end" });
        expect(yield* Effect.flip(on(closeSession()))).toEqual(
          new PeerError({ reason: "timed out session/close" }),
        );
      }),
    ));

  test("a refusal is the request's typed error", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(Effect.flip(on(prompt({ text: "hi" }))));
        yield* say({ id: (yield* next).id, error: { code: -32000, message: "log in" } });
        expect(yield* Fiber.join(fiber)).toEqual(new LoginRequired({ message: "log in" }));
        const other = yield* Effect.forkChild(Effect.flip(on(prompt({ text: "hi" }))));
        yield* say({ id: (yield* next).id, error: { code: 7, message: "busy" } });
        expect(yield* Fiber.join(other)).toEqual(new PeerError({ reason: "refused 7 busy" }));
      }),
    ));

  test("a notification carries no id and waits for nothing", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next } = yield* connectPeer();
        yield* on(cancel({ sessionId: "s1" }));
        expect(yield* next).toEqual({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "s1" },
        });
      }),
    ));

  test("events that arrive before anyone reads are kept, in order", () =>
    scoped(
      Effect.gen(function* () {
        const { on, say, hangUp } = yield* connectPeer();
        yield* say({ method: "session/update", params: { text: "one" } });
        yield* say({ method: "not/ours", params: {} });
        yield* say({ method: "session/update", params: { text: "two" } });
        yield* hangUp;
        yield* Effect.sleep(20);
        expect(yield* on(Stream.runCollect(updates()))).toEqual([{ text: "one" }, { text: "two" }]);
      }),
    ));
});

describe("asks", () => {
  test("the handler's result is the answer, and its error is a refusal", () =>
    scoped(
      Effect.gen(function* () {
        const { next, say } = yield* connectPeer({
          handlers: {
            onRequestPermission: ({ tool }) =>
              tool === "rm"
                ? Effect.fail(new Duplex.AskRefused({ code: -32001, message: "denied" }))
                : Effect.succeed({ optionId: `allow-${tool}` }),
          },
        });
        yield* say({ id: "a", method: "session/request_permission", params: { tool: "ls" } });
        expect(yield* next).toEqual({ jsonrpc: "2.0", id: "a", result: { optionId: "allow-ls" } });
        yield* say({ id: "b", method: "session/request_permission", params: { tool: "rm" } });
        expect(yield* next).toEqual({
          jsonrpc: "2.0",
          id: "b",
          error: { code: -32001, message: "denied" },
        });
      }),
    ));

  test("a refusal without a code keeps its message", () =>
    scoped(
      Effect.gen(function* () {
        const { next, say } = yield* connectPeer({
          handlers: {
            onRequestPermission: () => Effect.fail(new Duplex.AskRefused({ message: "not now" })),
          },
        });
        yield* say({ id: 1, method: "session/request_permission", params: { tool: "ls" } });
        expect(yield* next).toEqual({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32603, message: "not now" },
        });
      }),
    ));

  test("a refusal carries its data, and loses only data that is not JSON", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await scoped(
      Effect.gen(function* () {
        const { next, say } = yield* connectPeer({
          handlers: {
            onRequestPermission: ({ tool }) =>
              Effect.fail(
                new Duplex.AskRefused({
                  code: 7,
                  message: "denied",
                  data: tool === "ls" ? { tool, until: undefined } : { size: 1n },
                }),
              ),
          },
        });
        yield* say({ id: 1, method: "session/request_permission", params: { tool: "ls" } });
        expect((yield* next).error).toEqual({ code: 7, message: "denied", data: { tool: "ls" } });
        yield* say({ id: 2, method: "session/request_permission", params: { tool: "rm" } });
        expect((yield* next).error).toEqual({ code: 7, message: "denied" });
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(logged).toEqual([
      [
        "The handler of session/request_permission refused with data that can't be sent",
        expect.any(TypeError),
      ],
    ]);
  });

  test("no handler, a bad payload and a crash each get their JSON-RPC code", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await strict(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer({
          handlers: {
            onRequestPermission: () => {
              throw new Error("secret detail");
            },
          },
        });
        yield* say({ id: 1, method: "fs/read", params: { path: "/a" } });
        expect((yield* next).error).toEqual({ code: -32601, message: "Method not found" });
        yield* say({ id: 2, method: "session/request_permission", params: { tool: 1 } });
        expect((yield* next).error.code).toBe(-32602);
        yield* say({ id: 3, method: "session/request_permission", params: { tool: "ls" } });
        expect((yield* next).error).toEqual({ code: -32603, message: "Internal error" });
        yield* on(cancel({ sessionId: "still open" }));
        expect((yield* next).method).toBe("session/cancel");
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(logged).toEqual([
      ["The handler of session/request_permission crashed", new Error("secret detail")],
    ]);
  });

  test("a slow handler holds up nothing else", () =>
    scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const { on, next, say } = yield* connectPeer({
          handlers: {
            onRequestPermission: () => Effect.as(Deferred.await(gate), { optionId: "late" }),
            onReadFile: ({ path }) => Effect.succeed({ text: path }),
          },
        });
        yield* say({ id: "slow", method: "session/request_permission", params: { tool: "ls" } });
        yield* say({ id: "fast", method: "fs/read", params: { path: "/a" } });
        expect(yield* next).toEqual({ jsonrpc: "2.0", id: "fast", result: { text: "/a" } });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        yield* say({ id: (yield* next).id, result: { sessionId: "s" } });
        expect(yield* Fiber.join(fiber)).toEqual({ sessionId: "s" });
        yield* Deferred.succeed(gate, undefined);
        expect((yield* next).id).toBe("slow");
      }),
    ));

  test("the connection ending interrupts a running handler", () =>
    scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const { say, hangUp } = yield* connectPeer({
          handlers: {
            onRequestPermission: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
              ),
          },
        });
        yield* say({ id: 1, method: "session/request_permission", params: { tool: "ls" } });
        yield* Deferred.await(started);
        yield* hangUp;
        yield* Deferred.await(stopped);
      }),
    ));
});

describe("event handlers", () => {
  const update = (text: unknown) => ({ method: "session/update", params: { text } });
  const title = (text: unknown) => ({ method: "session/title", params: { text } });

  test("after a reply, drained waits for every event that came before it", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const slowly = ({ text }: { text: string }) =>
          Effect.andThen(
            Effect.sleep(5),
            Effect.sync(() => seen.push(text)),
          );
        const { connection, on, next, say } = yield* connectPeer({
          onEvent: { "session/update": slowly, "session/title": slowly },
        });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        const { id } = yield* next;
        yield* say(update("one"));
        yield* say(title("two"));
        yield* say(update("three"));
        yield* say({ id, result: { sessionId: "s" } });
        yield* Fiber.join(fiber);
        expect(seen).toEqual([]);
        yield* connection.drained;
        expect(seen).toEqual(["one", "two", "three"]);
        yield* connection.drained;
      }),
    ));

  test("a handler that fails, crashes or interrupts itself is logged, and the next event is handled", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await strict(
      Effect.gen(function* () {
        const seen: string[] = [];
        const { connection, on, next, say } = yield* connectPeer({
          onEvent: {
            "session/update": ({ text }) => {
              if (text === "throw") throw new Error("thrown");
              if (text === "fail") return Effect.fail("refused");
              if (text === "interrupt") return Effect.interrupt;
              return Effect.sync(() => seen.push(text));
            },
          },
        });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        const { id } = yield* next;
        for (const text of ["throw", "fail", "interrupt", 7, "last"]) yield* say(update(text));
        yield* say({ id, result: { sessionId: "s" } });
        yield* Fiber.join(fiber);
        yield* connection.drained;
        expect(seen).toEqual(["last"]);
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    const failed = "The handler of session/update failed";
    expect(logged).toEqual([
      ["Skipped a session/update message that does not match its schema", expect.any(Error)],
      [failed, new Error("thrown")],
      [failed, "refused"],
      [failed, expect.anything()],
    ]);
  });

  test("events that arrived before the connection ended are still handled", () =>
    scoped(
      Effect.gen(function* () {
        for (const end of ["hangUp", "drop"] as const) {
          const seen: string[] = [];
          const gate = yield* Deferred.make<void>();
          const peer = yield* connectPeer({
            onEvent: {
              "session/update": ({ text }) =>
                Effect.andThen(
                  Deferred.await(gate),
                  Effect.sync(() => seen.push(text)),
                ),
            },
          });
          const fiber = yield* Effect.forkChild(Effect.exit(peer.on(newSession({ cwd: "/" }))));
          yield* peer.next;
          yield* peer.say(update("one"));
          yield* peer.say(update("two"));
          yield* end === "hangUp" ? peer.hangUp : peer.drop("network");
          yield* Fiber.join(fiber);
          const waiting = yield* Effect.forkChild(peer.connection.drained);
          yield* Effect.sleep(5);
          expect(waiting.pollUnsafe()).toBeUndefined();
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(waiting);
          expect(seen).toEqual(["one", "two"]);
        }
      }),
    ));

  test("closing the scope interrupts a handler and frees whoever waits for it", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const { connection, waiting } = yield* Effect.scoped(
          Effect.gen(function* () {
            const { connection, say } = yield* connectPeer({
              onEvent: {
                "session/update": () =>
                  Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
                  ),
              },
            });
            yield* say(update("one"));
            yield* Deferred.await(started);
            const waiting = yield* Effect.forkDetach(connection.drained);
            yield* Effect.sleep(5);
            expect(waiting.pollUnsafe()).toBeUndefined();
            return { connection, waiting };
          }),
        );
        yield* Deferred.await(stopped);
        yield* Fiber.join(waiting);
        yield* connection.drained;
      }).pipe(Effect.provide(Logger.layer([logger]))) as Effect.Effect<void>,
    );
    expect(logged).toEqual([]);
  });

  test("an event no handler reads does not hold up drained, and keeps its stream", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const { connection, on, next, say, hangUp } = yield* connectPeer({
          onEvent: { "session/title": ({ text }) => Effect.sync(() => seen.push(text)) },
        });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        const { id } = yield* next;
        yield* say(update("unread"));
        yield* say({ method: "not/ours", params: {} });
        yield* say(title("read"));
        yield* say({ id, result: { sessionId: "s" } });
        yield* Fiber.join(fiber);
        yield* connection.drained;
        expect(seen).toEqual(["read"]);
        yield* hangUp;
        expect(yield* on(Stream.runCollect(updates()))).toEqual([{ text: "unread" }]);
        expect(yield* Effect.flip(Stream.runDrain(connection.events("session/title")))).toEqual(
          new PeerError({ reason: "invalid session/title" }),
        );
      }),
    ));

  test("a handler too far behind ends the connection", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer({
          eventBuffer: 2,
          onEvent: { "session/update": () => Effect.never },
        });
        const fiber = yield* Effect.forkChild(Effect.flip(on(newSession({ cwd: "/" }))));
        yield* next;
        for (const text of ["running", "1", "2", "3"]) yield* say(update(text));
        expect(yield* Fiber.join(fiber)).toEqual(
          new PeerError({ reason: "overflow session/update" }),
        );
      }),
    ));
});

describe("closed", () => {
  const update = (text: string) => ({ method: "session/update", params: { text } });

  test.each([
    { how: "the peer hangs up", reason: "closed by peer", options: {} },
    { how: "the transport fails", reason: "network", options: {} },
    {
      how: "an event stream overflows",
      reason: "overflow session/update",
      options: { eventBuffer: 1, closeOnOverflow: true },
    },
  ])("tells everyone who waits, before and after, that $how", ({ how, reason, options }) =>
    scoped(
      Effect.gen(function* () {
        const peer = yield* connectPeer({
          onClosed: (by) => new PeerError({ reason: `closed by ${by}` }),
          ...options,
        });
        const waiting = yield* Effect.forkChild(
          Effect.all([peer.connection.closed, peer.connection.closed], {
            concurrency: "unbounded",
          }),
        );
        yield* Effect.sleep(10);
        expect(waiting.pollUnsafe()).toBeUndefined();
        if (how === "the peer hangs up") yield* peer.hangUp;
        else if (how === "the transport fails") yield* peer.drop("network");
        else yield* Effect.andThen(peer.say(update("one")), peer.say(update("two")));
        const why = new PeerError({ reason });
        expect(yield* Fiber.join(waiting)).toEqual([why, why]);
        expect(yield* peer.connection.closed).toEqual(why);
        expect(yield* Effect.flip(peer.on(newSession({ cwd: "/" })))).toEqual(why);
      }),
    ),
  );

  test("comes after the handlers of every event that arrived before the end", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const gate = yield* Deferred.make<void>();
        const peer = yield* connectPeer({
          onEvent: {
            "session/update": ({ text }) =>
              Effect.andThen(
                Deferred.await(gate),
                Effect.sync(() => seen.push(text)),
              ),
          },
        });
        yield* peer.say(update("one"));
        yield* peer.say(update("two"));
        yield* peer.hangUp;
        const waiting = yield* Effect.forkChild(peer.connection.closed);
        yield* Effect.sleep(10);
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(waiting);
        expect(seen).toEqual(["one", "two"]);
      }),
    ));

  test("comes after events that were held as the connection ended, once they have a handler", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const peer = yield* connectPeer({ events: [], holdUntilHandled: true });
        yield* peer.say(update("one"));
        yield* peer.hangUp;
        yield* peer.connection.closed;
        yield* peer.connection.handle({
          events: [{ type: "session/update", input: Update }],
          onEvent: {
            "session/update": ({ text }) =>
              Effect.andThen(
                Effect.sleep(10),
                Effect.sync(() => seen.push(text)),
              ),
          },
        });
        yield* peer.connection.closed;
        expect(seen).toEqual(["one"]);
      }),
    ));

  test("comes, as does drained, when our scope closes as soon as the connection is open", () =>
    run(
      Effect.gen(function* () {
        const { connection } = yield* Effect.scoped(connectPeer());
        yield* connection.drained;
        expect(yield* connection.closed).toEqual(new PeerError({ reason: "closed" }));
      }),
    ));

  test("comes when our own scope closes, whatever its handlers do", () =>
    run(
      Effect.gen(function* () {
        const { connection, waiting } = yield* Effect.scoped(
          Effect.gen(function* () {
            const { connection, say } = yield* connectPeer({
              onClosed: (by) => new PeerError({ reason: `closed by ${by}` }),
              onEvent: { "session/update": () => Effect.never },
            });
            yield* say(update("one"));
            const waiting = yield* Effect.forkDetach(connection.closed);
            yield* Effect.sleep(10);
            expect(waiting.pollUnsafe()).toBeUndefined();
            return { connection, waiting };
          }),
        );
        const why = new PeerError({ reason: "closed by scope" });
        expect(yield* Fiber.join(waiting)).toEqual(why);
        expect(yield* connection.closed).toEqual(why);
      }),
    ));
});

describe("messages in no list", () => {
  const cancellation = { method: "$/cancel", idParam: "requestId" };

  test("an ask goes to `onUnknownAsk`, unless it is listed without a handler", async () => {
    const problems: string[] = [];
    await scoped(
      Effect.gen(function* () {
        const { next, say } = yield* connectPeer({
          onUnknownAsk: ({ type, payload }) =>
            type === "_acme/refuse"
              ? Effect.fail(new Duplex.AskRefused({ code: 7, message: "denied" }))
              : Effect.succeed(
                  type === "_acme/bigint" ? 1n : type === "_acme/nothing" ? undefined : { payload },
                ),
          onProblem: ({ _tag }) => Effect.sync(() => void problems.push(_tag)),
        });
        const ask = Effect.fnUntraced(function* (method: string, params?: object) {
          yield* say({ id: method, method, params });
          const { id, ...answer } = yield* next;
          expect(id).toBe(method);
          return answer;
        });
        const jsonrpc = "2.0";
        expect(yield* ask("_acme/echo", { a_b: [1] })).toEqual({
          jsonrpc,
          result: { payload: { a_b: [1] } },
        });
        expect(yield* ask("_acme/bare")).toEqual({ jsonrpc, result: { payload: null } });
        expect(yield* ask("_acme/nothing")).toEqual({ jsonrpc, result: null });
        expect(yield* ask("_acme/refuse")).toEqual({
          jsonrpc,
          error: { code: 7, message: "denied" },
        });
        expect((yield* ask("_acme/bigint")).error.code).toBe(-32603);
        expect((yield* ask("fs/read", { path: "/a" })).error.code).toBe(-32601);
      }),
    );
    expect(problems).toEqual(["UnsendableAnswer"]);
  });

  test("the peer can cancel an unknown ask", () =>
    scoped(
      Effect.gen(function* () {
        const { next, say } = yield* connectPeer(
          { onUnknownAsk: () => Effect.never },
          { cancellation },
        );
        yield* say({ id: 1, method: "_acme/wait" });
        yield* say({ method: "$/cancel", params: { requestId: 1 } });
        expect((yield* next).error.code).toBe(-32800);
      }),
    ));

  test("an event goes to `onUnknownEvent`, in turn with the others", () =>
    scoped(
      Effect.gen(function* () {
        const seen: unknown[] = [];
        const { connection, say } = yield* connectPeer({
          onEvent: {
            "session/update": ({ text }) =>
              Effect.andThen(
                Effect.sleep(10),
                Effect.sync(() => seen.push(text)),
              ),
          },
          onUnknownEvent: (message) => Effect.sync(() => seen.push(message)),
        });
        yield* say({ method: "session/update", params: { text: "one" } });
        yield* say({ method: "_acme/note", params: { n: 1 } });
        yield* say({ method: "_acme/bare" });
        yield* Effect.sleep(1);
        yield* connection.drained;
        expect(seen).toEqual([
          "one",
          { type: "_acme/note", payload: { n: 1 } },
          { type: "_acme/bare", payload: null },
        ]);
      }),
    ));

  test("one that arrives before `handle` waits for it", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const { connection, next, say } = yield* connectPeer({ holdUntilHandled: true });
        yield* say({ method: "_acme/note" });
        yield* say({ id: 1, method: "_acme/ask" });
        yield* Effect.sleep(10);
        yield* connection.handle({
          onUnknownAsk: ({ type }) => Effect.succeed(type),
          onUnknownEvent: ({ type }) => Effect.sync(() => seen.push(type)),
        });
        expect(yield* next).toEqual({ jsonrpc: "2.0", id: 1, result: "_acme/ask" });
        yield* connection.drained;
        expect(seen).toEqual(["_acme/note"]);
      }),
    ));
});

describe("handlers bound after open", () => {
  const update = (text: unknown) => ({ method: "session/update", params: { text } });
  const late = { events: [], asks: [], holdUntilHandled: true };
  const readFile: Duplex.Ask = {
    key: "onReadFile",
    type: "fs/read",
    input: S.Struct({ path: S.String }),
    output: S.Struct({ text: S.String }),
  };
  const read = (id: unknown, path: string) => ({ id, method: "fs/read", params: { path } });

  test("what arrives between the version and its handlers waits for them, in order", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const { connection, on, next, say } = yield* connectPeer(late);
        const initialize = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        yield* say({ id: (yield* next).id, result: { sessionId: "v2" } });
        yield* say(update("one"));
        yield* say(read("a", "/a"));
        yield* say({ id: "b", method: "not/ours" });
        yield* say(update("two"));
        expect(yield* Fiber.join(initialize)).toEqual({ sessionId: "v2" });
        yield* Effect.sleep(5);
        yield* connection.drained;
        yield* connection.handle({
          events: [
            {
              type: "session/update",
              input: S.Struct({ body: S.String.pipe(T.Body("text")) }),
            },
          ],
          asks: [readFile],
          onEvent: {
            "session/update": ({ body }) => Effect.sync(() => seen.push(body)),
          },
          handlers: { onReadFile: ({ path }) => Effect.succeed({ text: path }) },
        });
        yield* connection.drained;
        expect(seen).toEqual(["one", "two"]);
        const answers = [yield* next, yield* next];
        expect(answers).toContainEqual({ jsonrpc: "2.0", id: "a", result: { text: "/a" } });
        expect(answers).toContainEqual({
          jsonrpc: "2.0",
          id: "b",
          error: { code: -32601, message: "Method not found" },
        });
        yield* say({ id: "c", method: "not/ours" });
        expect((yield* next).error.code).toBe(-32601);
      }),
    ));

  test("what arrives while held messages are handled stays behind them", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const gate = yield* Deferred.make<void>();
        const wire = Duplex.jsonRpc({
          onUnreadable: () => new PeerError({ reason: "unreadable" }),
        });
        const { connection, next, say } = yield* connectPeer({
          ...late,
          wire: {
            ...wire,
            encode: (message) => Effect.andThen(Deferred.await(gate), wire.encode(message)),
          },
        });
        yield* say({ id: "a", method: "not/ours" });
        yield* say(update("held"));
        yield* Effect.sleep(5);
        const binding = yield* Effect.forkChild(
          connection.handle({
            events: [{ type: "session/update", input: Update }],
            onEvent: { "session/update": ({ text }) => Effect.sync(() => seen.push(text)) },
          }),
        );
        yield* Effect.sleep(5);
        yield* say(update("new"));
        yield* Effect.sleep(5);
        expect(seen).toEqual([]);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(binding);
        expect((yield* next).error.code).toBe(-32601);
        yield* connection.drained;
        expect(seen).toEqual(["held", "new"]);
      }),
    ));

  test("a held ask the peer cancels never runs", () =>
    scoped(
      Effect.gen(function* () {
        const asked: string[] = [];
        const { connection, next, say } = yield* connectPeer(late, {
          cancellation: { method: "$/cancel", idParam: "requestId" },
        });
        yield* say(read("a", "/a"));
        yield* say(read("b", "/b"));
        yield* say({ method: "$/cancel", params: { requestId: "a" } });
        expect(yield* next).toEqual({
          jsonrpc: "2.0",
          id: "a",
          error: { code: -32800, message: "Request cancelled" },
        });
        yield* connection.handle({
          asks: [readFile],
          handlers: {
            onReadFile: ({ path }) => {
              asked.push(path);
              return Effect.succeed({ text: path });
            },
          },
        });
        expect((yield* next).id).toBe("b");
        expect(asked).toEqual(["/b"]);
      }),
    ));

  test("holding too much ends the connection", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer({ ...late, eventBuffer: 2 });
        const fiber = yield* Effect.forkChild(Effect.flip(on(newSession({ cwd: "/" }))));
        yield* next;
        for (const text of ["1", "2", "3"]) yield* say(update(text));
        expect(yield* Fiber.join(fiber)).toEqual(
          new PeerError({ reason: "overflow session/update" }),
        );
      }),
    ));

  test("after the connection ended, held events are handled and held asks are not", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const { connection, on, next, say, hangUp } = yield* connectPeer(late);
        const fiber = yield* Effect.forkChild(Effect.exit(on(newSession({ cwd: "/" }))));
        yield* next;
        yield* say(update("one"));
        yield* say(read("a", "/a"));
        yield* say({ method: "session/title", params: { text: "title" } });
        yield* hangUp;
        yield* Fiber.join(fiber);
        yield* connection.handle({
          events: [
            { type: "session/update", input: Update },
            { type: "session/title", input: Update },
          ],
          asks: [readFile],
          onEvent: { "session/update": ({ text }) => Effect.sync(() => seen.push(text)) },
          handlers: {
            onReadFile: ({ path }) => {
              seen.push(path);
              return Effect.succeed({ text: path });
            },
          },
        });
        yield* connection.drained;
        yield* Effect.sleep(5);
        expect(seen).toEqual(["one"]);
        expect(yield* Stream.runCollect(connection.events("session/title"))).toEqual([
          { text: "title" },
        ]);
      }),
    ));

  test("a new handler takes over from the stream, and types without one keep theirs", () =>
    scoped(
      Effect.gen(function* () {
        const seen: string[] = [];
        const push = (prefix: string) => ({
          "session/update": ({ text }: { text: string }) =>
            Effect.sync(() => seen.push(`${prefix} ${text}`)),
        });
        const { connection, on, next, say } = yield* connectPeer({
          handlers: { onReadFile: () => Effect.succeed({ text: "first" }) },
        });
        const roundTrip = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
          yield* say({ id: (yield* next).id, result: { sessionId: "s" } });
          yield* Fiber.join(fiber);
          yield* connection.drained;
        });
        yield* say(update("one"));
        yield* say(update("two"));
        yield* roundTrip;
        expect(seen).toEqual([]);
        const reader = yield* Effect.forkChild(
          Stream.runCollect(connection.events("session/title")),
        );
        const events = [{ type: "session/update", input: Update }];
        const before = connection.events("session/update");
        yield* connection.handle({ events, onEvent: push("a") });
        expect(yield* Stream.runCollect(before)).toEqual([]);
        yield* say(update("three"));
        yield* roundTrip;
        yield* connection.handle({ events, asks: [readFile] });
        yield* say(update("four"));
        yield* roundTrip;
        yield* connection.handle({ events, onEvent: push("b") });
        yield* say(update("five"));
        yield* roundTrip;
        expect(seen).toEqual(["a one", "a two", "a three", "a four", "b five"]);
        yield* say(read("a", "/a"));
        expect((yield* next).result).toEqual({ text: "first" });
        expect(reader.pollUnsafe()).toBeUndefined();
      }),
    ));

  test("a handler runs in the context it was bound in, with a scope for each call", () =>
    scoped(
      Effect.gen(function* () {
        class Name extends Context.Service<Name, string>()("DuplexTest/Name") {}
        const closed = yield* Queue.unbounded<string>();
        const named = Effect.gen(function* () {
          const name = yield* Name;
          yield* Effect.addFinalizer(() => Queue.offer(closed, name));
          return { text: name };
        });
        const { connection, next, say } = yield* connectPeer(late).pipe(
          Effect.provideService(Name, "open"),
        );
        yield* connection
          .handle({
            events: [{ type: "session/update", input: Update }],
            asks: [readFile],
            onEvent: { "session/update": () => named },
            handlers: { onReadFile: () => named },
          })
          .pipe(Effect.provideService(Name, "bound"));
        yield* say(read("a", "/a"));
        expect((yield* next).result).toEqual({ text: "bound" });
        yield* say(update("one"));
        expect([yield* Queue.take(closed), yield* Queue.take(closed)]).toEqual(["bound", "bound"]);
      }),
    ));

  test("closing the scope interrupts a handler bound late, and answers nothing", () =>
    run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopped = yield* Deferred.make<void>();
        const sent = yield* Effect.scoped(
          Effect.gen(function* () {
            const { connection, say, sent } = yield* connectPeer(late);
            yield* connection.handle({
              asks: [readFile],
              handlers: {
                onReadFile: () =>
                  Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
                  ),
              },
            });
            yield* say(read("a", "/a"));
            yield* Deferred.await(started);
            return sent;
          }),
        );
        yield* Deferred.await(stopped);
        expect(yield* Queue.size(sent)).toBe(0);
      }) as Effect.Effect<void>,
    ));
});

describe("problems", () => {
  const permission = (id: number, tool: string) => ({
    id,
    method: "session/request_permission",
    params: { tool },
  });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const troubled = {
    skipInvalidEvents: true,
    handlers: {
      onRequestPermission: ({ tool }: { tool: string }) => {
        if (tool === "crash") throw new Error("thrown");
        return tool === "refuse"
          ? Effect.fail(new Duplex.AskRefused({ code: 7, message: "no", data: 1n }))
          : Effect.succeed(cyclic);
      },
    },
    onEvent: { "session/title": () => Effect.fail("refused") },
  };

  /** Runs into every problem, and returns the errors the peer got. */
  const cause = Effect.fn(function* (options: Partial<Duplex.OpenOptions<PeerError, never>>) {
    const { connection, next, say, sayText } = yield* connectPeer(
      { ...troubled, ...options },
      { surviveUnreadable: true },
    );
    const errors: unknown[] = [];
    for (const [index, tool] of ["crash", "cyclic", "refuse"].entries()) {
      yield* say(permission(index, tool));
      errors.push((yield* next).error);
    }
    yield* say({ method: "session/update", params: { text: 1234 } });
    yield* sayText("token=hunter2");
    yield* say({ method: "session/title", params: { text: "title" } });
    yield* say(permission(3, "refuse"));
    yield* next;
    yield* connection.drained;
    return errors;
  });
  const internal = { code: -32603, message: "Internal error" };
  const errors = [internal, internal, { code: 7, message: "no" }];

  test("each goes to the hook in place of the log, and the peer gets the same answers", async () => {
    const problems: Duplex.Problem<PeerError>[] = [];
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await strict(
      Effect.gen(function* () {
        const onProblem = (problem: Duplex.Problem<PeerError>) =>
          Effect.sync(() => void problems.push(problem));
        expect(yield* cause({ onProblem })).toEqual(errors);
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    const type = "session/request_permission";
    const refusal = { _tag: "UnsendableRefusalData", type, cause: expect.any(TypeError) };
    const failed = { _tag: "EventHandlerFailed", type: "session/title", cause: "refused" };
    expect(problems).toContainEqual(failed);
    expect(problems.filter(({ _tag }) => _tag !== failed._tag)).toEqual([
      { _tag: "AskCrashed", type, cause: new Error("thrown") },
      { _tag: "UnsendableAnswer", type, cause: expect.anything() },
      refusal,
      {
        _tag: "InvalidEvent",
        type: "session/update",
        error: new PeerError({ reason: "invalid session/update" }),
        cause: expect.objectContaining({ path: ["text"], actual: 1234 }),
      },
      {
        _tag: "Unreadable",
        error: new PeerError({ reason: "unreadable" }),
        skipped: "not JSON, 13 characters",
      },
      refusal,
    ]);
    expect(logged).toEqual([]);
  });

  test("a hook that crashes is logged, and changes nothing else", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await strict(
      Effect.gen(function* () {
        const onProblem = () => {
          throw new Error("hook");
        };
        expect(yield* cause({ onProblem })).toEqual(errors);
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(logged).toEqual(
      Array.from({ length: 7 }, () => ["`onProblem` crashed", new Error("hook")]),
    );
  });
});

describe("cancellation", () => {
  const cancellation = { method: "$/cancel", idParam: "requestId" };
  const cancelMessage = (requestId: unknown) => ({ method: "$/cancel", params: { requestId } });

  test("an interrupted or timed out request tells the peer, once", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer({}, { cancellation });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        const { id } = yield* next;
        yield* Fiber.interrupt(fiber);
        expect(yield* next).toEqual({ jsonrpc: "2.0", ...cancelMessage(id) });
        yield* say({ id, error: { code: -32800, message: "Request cancelled" } });

        yield* Effect.flip(on(closeSession()));
        const timedOut = yield* next;
        expect(yield* next).toEqual({ jsonrpc: "2.0", ...cancelMessage(timedOut.id) });

        const answered = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        yield* say({ id: (yield* next).id, result: { sessionId: "s" } });
        expect(yield* Fiber.join(answered)).toEqual({ sessionId: "s" });
        yield* Fiber.interrupt(answered);
        yield* on(cancel({ sessionId: "last" }));
        expect((yield* next).method).toBe("session/cancel");
      }),
    ));

  test("a request interrupted as the connection ends sends nothing", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, sent, hangUp } = yield* connectPeer({}, { cancellation });
        const fiber = yield* Effect.forkChild(Effect.exit(on(newSession({ cwd: "/" }))));
        yield* next;
        yield* hangUp;
        yield* Fiber.join(fiber);
        yield* Fiber.interrupt(fiber);
        expect(yield* Queue.size(sent)).toBe(0);
      }),
    ));

  test("the peer's cancel interrupts that handler only, and gets one answer", () =>
    scoped(
      Effect.gen(function* () {
        const stopped = yield* Queue.unbounded<string>();
        const gate = yield* Deferred.make<void>();
        const { next, say, sent } = yield* connectPeer(
          {
            handlers: {
              onRequestPermission: ({ tool }) =>
                Effect.as(Deferred.await(gate), { optionId: tool }).pipe(
                  Effect.onInterrupt(() => Queue.offer(stopped, tool)),
                ),
            },
          },
          { cancellation },
        );
        const ask = (id: unknown, tool: string) =>
          say({ id, method: "session/request_permission", params: { tool } });
        yield* ask(1, "one");
        yield* ask("1", "two");
        yield* say(cancelMessage(1));
        yield* say(cancelMessage(1));
        yield* say(cancelMessage("unknown"));
        yield* say(cancelMessage(null));
        expect(yield* next).toEqual({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32800, message: "Request cancelled" },
        });
        expect(yield* Queue.take(stopped)).toBe("one");
        yield* Deferred.succeed(gate, undefined);
        expect(yield* next).toEqual({ jsonrpc: "2.0", id: "1", result: { optionId: "two" } });
        yield* say(cancelMessage("1"));
        yield* Effect.sleep(20);
        expect(yield* Queue.size(sent)).toBe(0);
      }),
    ));

  test("a handler that interrupts itself was not cancelled", () =>
    scoped(
      Effect.gen(function* () {
        const { next, say } = yield* connectPeer(
          { handlers: { onRequestPermission: () => Effect.interrupt } },
          { cancellation },
        );
        yield* say({ id: 1, method: "session/request_permission", params: { tool: "ls" } });
        expect((yield* next).error).toEqual({ code: -32603, message: "Internal error" });
      }),
    ));

  test("without the option, neither side cancels", () =>
    scoped(
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const { on, next, say } = yield* connectPeer({
          handlers: {
            onRequestPermission: () => Effect.as(Deferred.await(gate), { optionId: "done" }),
          },
        });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        yield* next;
        yield* Fiber.interrupt(fiber);
        yield* say({ id: 1, method: "session/request_permission", params: { tool: "ls" } });
        yield* say(cancelMessage(1));
        yield* Effect.sleep(20);
        yield* Deferred.succeed(gate, undefined);
        expect(yield* next).toEqual({ jsonrpc: "2.0", id: 1, result: { optionId: "done" } });
      }),
    ));
});

describe("failures are typed", () => {
  test("a reply that does not match its schema", () =>
    strict(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(Effect.flip(on(newSession({ cwd: "/" }))));
        yield* say({ id: (yield* next).id, result: { sessionId: 1 } });
        expect(yield* Fiber.join(fiber)).toEqual(new PeerError({ reason: "invalid session/new" }));
      }),
    ));

  test("an input that can't be sent", () =>
    scoped(
      Effect.gen(function* () {
        const { on } = yield* connectPeer();
        const cyclic: Record<string, unknown> = { cwd: "/" };
        cyclic.self = cyclic;
        expect(yield* Effect.flip(on(newSession(cyclic)))).toEqual(
          new PeerError({ reason: "invalid session/new" }),
        );
      }),
    ));

  test("an event that does not match its schema fails its stream only", () =>
    strict(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        yield* say({ method: "session/update", params: { text: 1 } });
        const error = yield* Effect.flip(on(Stream.runDrain(updates())));
        expect(error).toEqual(new PeerError({ reason: "invalid session/update" }));
        yield* on(cancel({ sessionId: "still open" }));
        expect((yield* next).method).toBe("session/cancel");
      }),
    ));

  test("an event that does not match its schema is logged and skipped when asked", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await strict(
      Effect.gen(function* () {
        const { on, say, hangUp } = yield* connectPeer({ skipInvalidEvents: true });
        yield* say({ method: "session/update", params: { text: "one" } });
        yield* say({ method: "session/update", params: { text: 1234 } });
        yield* say({ method: "session/update", params: { text: "two" } });
        yield* hangUp;
        expect(yield* on(Stream.runCollect(updates()))).toEqual([{ text: "one" }, { text: "two" }]);
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(logged).toEqual([
      ["Skipped a session/update message that does not match its schema", expect.any(Error)],
    ]);
    expect(String(logged)).toContain("[REDACTED]");
    expect(String(logged)).not.toContain("1234");
  });

  test("an unreadable frame fails the waiting requests and keeps the connection", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say, sayText } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(Effect.flip(on(newSession({ cwd: "/" }))));
        yield* next;
        yield* sayText("{oops");
        expect(yield* Fiber.join(fiber)).toEqual(new PeerError({ reason: "unreadable" }));
        const again = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        yield* say({ id: (yield* next).id, result: { sessionId: "s" } });
        expect(yield* Fiber.join(again)).toEqual({ sessionId: "s" });
      }),
    ));

  test("an unreadable frame is logged and skipped when the wire survives it", async () => {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    await scoped(
      Effect.gen(function* () {
        const { on, next, say, sayText } = yield* connectPeer({}, { surviveUnreadable: true });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        const { id } = yield* next;
        yield* sayText("token=hunter2");
        yield* say({ id: null, error: { code: -32700, message: "hunter2" } });
        yield* sayText(JSON.stringify([7, { jsonrpc: "2.0", id, result: { sessionId: "s" } }]));
        expect(yield* Fiber.join(fiber)).toEqual({ sessionId: "s" });
      }).pipe(Effect.provide(Logger.layer([logger]))),
    );
    expect(logged).toEqual([
      ["Skipped an unreadable frame: not JSON, 13 characters"],
      ["Skipped an unreadable frame: an error without a request id, code -32700"],
      ["Skipped an unreadable frame: not a JSON-RPC message"],
    ]);
  });

  test("a dropped connection fails waiting requests, event streams and later calls", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, drop, closes } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(Effect.flip(on(newSession({ cwd: "/" }))));
        yield* next;
        yield* drop("network");
        const dropped = new PeerError({ reason: "network" });
        expect(yield* Fiber.join(fiber)).toEqual(dropped);
        expect(yield* Effect.flip(on(Stream.runDrain(updates())))).toEqual(dropped);
        expect(yield* Effect.flip(on(newSession({ cwd: "/" })))).toEqual(dropped);
        expect(yield* Effect.flip(on(cancel({ sessionId: "s" })))).toEqual(dropped);
        expect(closes()).toBe(1);
      }),
    ));

  test("a clean close ends event streams and fails waiting requests", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, hangUp } = yield* connectPeer();
        const fiber = yield* Effect.forkChild(Effect.flip(on(newSession({ cwd: "/" }))));
        yield* next;
        yield* hangUp;
        expect(yield* Fiber.join(fiber)).toEqual(new PeerError({ reason: "closed" }));
        yield* on(Stream.runDrain(updates()));
      }),
    ));

  test("a call after the scope closed fails", () =>
    run(
      Effect.gen(function* () {
        const { on, closes } = yield* Effect.scoped(connectPeer());
        const error = yield* Effect.flip(on(newSession({ cwd: "/" })));
        expect(error).toEqual(new PeerError({ reason: "closed" }));
        expect(closes()).toBe(1);
      }) as Effect.Effect<void>,
    ));

  test("an overflow fails the unread stream, and ends the connection only when asked", () =>
    scoped(
      Effect.gen(function* () {
        for (const closeOnOverflow of [false, true]) {
          const { on, say, closes } = yield* connectPeer({
            eventBuffer: 2,
            closeOnOverflow,
          });
          for (const text of ["1", "2", "3"])
            yield* say({ method: "session/update", params: { text } });
          yield* Effect.sleep(20);
          const error = yield* Effect.flip(on(Stream.runDrain(updates())));
          expect(error).toEqual(new PeerError({ reason: "overflow session/update" }));
          expect(closes()).toBe(closeOnOverflow ? 1 : 0);
        }
      }),
    ));

  test("an interrupted request ignores its late reply", () =>
    scoped(
      Effect.gen(function* () {
        const { on, next, say } = yield* connectPeer();
        const timedOut = yield* on(newSession({ cwd: "/" })).pipe(
          Effect.timeoutOption("20 millis"),
        );
        expect(timedOut._tag).toBe("None");
        yield* say({ id: (yield* next).id, result: { sessionId: "late" } });
        const fiber = yield* Effect.forkChild(on(newSession({ cwd: "/" })));
        yield* say({ id: (yield* next).id, result: { sessionId: "s" } });
        expect(yield* Fiber.join(fiber)).toEqual({ sessionId: "s" });
      }),
    ));
});
