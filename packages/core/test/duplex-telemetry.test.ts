import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Metric from "effect/Metric";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import type * as Scope from "effect/Scope";
import * as Tracer from "effect/Tracer";
import { describe, expect, test } from "vitest";
import * as Duplex from "../src/duplex.ts";
import { SensitiveValue } from "../src/protocol-rest.ts";
import * as S from "../src/schema-lite.ts";
import { TelemetryDebug } from "../src/telemetry-debug.ts";
import { TelemetryMetrics } from "../src/telemetry-metrics.ts";
import type { ServiceTelemetry } from "../src/telemetry.ts";

class Peer extends Context.Service<Peer, Duplex.Connection<string>>()("DuplexTelemetry/Peer") {}

const protocol: Duplex.Protocol<Peer, string> = {
  connection: Peer,
  refused: ({ code }) => `refused ${code}`,
  timedOut: () => "timed out",
};
const telemetry: ServiceTelemetry = { system: "jsonrpc", prefix: "Test", templates: false };
const input = S.Struct({ text: S.String, apiKey: S.String.pipe(SensitiveValue()) });
const output = S.Struct({ token: S.String.pipe(SensitiveValue()) });

const prompt = Duplex.request(() => ({
  protocol,
  type: "session/prompt",
  input,
  output,
  errors: [],
  telemetry,
  span: { op: "Prompt", method: "session/prompt" },
}));
const cancel = Duplex.notify(() => ({
  protocol,
  type: "session/cancel",
  input: S.Struct({}),
  telemetry,
  span: { op: "Cancel", method: "session/cancel" },
}));
const untraced = Duplex.notify(() => ({ protocol, type: "note", input: S.Struct({}) }));

const params = { text: "my prompt", apiKey: "secret123" };
const ask = { jsonrpc: "2.0", id: "a", method: "session/permission", params };

/** A connection whose permission asks `onPermission` answers, and the spans of what runs on it. */
const open = Effect.fnUntraced(function* (
  onPermission: (input: any) => Effect.Effect<unknown, Duplex.AskRefused> = () =>
    Effect.succeed({ token: "secret456" }),
) {
  const sent = yield* Queue.unbounded<string>();
  const inbox = yield* Queue.unbounded<string, Cause.Done>();
  const connection = yield* Duplex.open<string>({
    asks: [
      {
        key: "onPermission",
        type: "session/permission",
        input,
        output,
        telemetry,
        span: { op: "Permission", method: "session/permission", kind: "server" },
      },
    ],
    handlers: { onPermission },
    wire: Duplex.jsonRpc({
      onUnreadable: () => "unreadable",
      cancellation: { method: "$/cancel", idParam: "id" },
    }),
    transport: {
      pull: Effect.map(Queue.take(inbox), (frame) => [frame]),
      write: (frame) => Effect.asVoid(Queue.offer(sent, String(frame))),
    },
    onInvalid: () => "invalid",
    onClosed: () => "closed",
    onOverflow: () => "overflow",
  });
  return {
    on: <A, E>(call: Effect.Effect<A, E, Peer>) => Effect.provideService(call, Peer, connection),
    say: (message: object) => Queue.offer(inbox, JSON.stringify(message)),
    next: Effect.map(Queue.take(sent), (text) => JSON.parse(text)),
  };
});

const traced = async <A, E>(program: Effect.Effect<A, E, Scope.Scope>) => {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const value = await Effect.runPromise(
    program.pipe(Effect.scoped, Effect.withTracer(tracer), Effect.timeout("4 seconds")),
  );
  return {
    value,
    spans: spans.map(({ name, kind, attributes, events, links }) => ({
      name,
      kind,
      attributes: Object.fromEntries(attributes),
      events,
      links,
    })),
    native: spans,
  };
};

describe("the span of a call", () => {
  test("is a client span with the method and the failure, and none of the payload", async () => {
    const { spans } = await traced(
      Effect.gen(function* () {
        const { on, next, say } = yield* open();
        for (const answer of [
          { result: { token: "secret456" } },
          { error: { code: 7, message: "secret789" } },
        ]) {
          const call = yield* Effect.forkChild(Effect.exit(on(prompt(params))));
          yield* say({ jsonrpc: "2.0", id: (yield* next).id, ...answer });
          yield* Fiber.join(call);
        }
        yield* on(cancel({}));
        yield* on(untraced({}));
      }),
    );
    const span = (name: string, attributes: object) => ({
      name,
      kind: "client",
      attributes: { "rpc.system.name": "jsonrpc", ...attributes },
      events: [],
      links: [],
    });
    expect(spans).toEqual([
      span("Test.Prompt", { "rpc.method": "session/prompt" }),
      span("Test.Prompt", { "rpc.method": "session/prompt", "error.type": "_OTHER" }),
      span("Test.Cancel", { "rpc.method": "session/cancel" }),
    ]);
  });

  test("a failed call names the caller's line", async () => {
    const { value } = await traced(
      Effect.gen(function* () {
        const { on, next, say } = yield* open();
        const call = yield* Effect.forkChild(Effect.exit(on(prompt(params))));
        yield* say({ jsonrpc: "2.0", id: (yield* next).id, error: { code: 7, message: "no" } });
        return (yield* Fiber.join(call)) as Exit.Failure<unknown, unknown>;
      }),
    );
    expect(Context.getOrUndefined(Cause.annotations(value.cause), Cause.StackTrace)).toMatchObject({
      name: "Test.Prompt",
    });
  });
});

describe("the span of a handled ask", () => {
  test("is a server span, the parent of its handler's, without the payload", async () => {
    let http: boolean | undefined;
    const { spans, native } = await traced(
      Effect.gen(function* () {
        const { next, say } = yield* open(({ apiKey }) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<never>();
            const untraced = Context.get(context, HttpClient.TracerDisabledWhen);
            http = !untraced({} as never);
            return { token: Redacted.value(apiKey as Redacted.Redacted<string>) };
          }).pipe(Effect.withSpan("handler")),
        );
        yield* say(ask);
        expect((yield* next).result).toEqual({ token: "secret123" });
      }),
    );
    expect(spans.map(({ name, kind }) => [name, kind])).toEqual([
      ["Test.Permission", "server"],
      ["handler", "internal"],
    ]);
    expect(spans[0]!.attributes).toEqual({
      "rpc.system.name": "jsonrpc",
      "rpc.method": "session/permission",
    });
    expect(native[1]!.parent).toMatchObject({ _tag: "Some", value: { name: "Test.Permission" } });
    expect(JSON.stringify(spans)).not.toMatch(/secret|my prompt/);
    expect(http).toBe(true);
  });

  test("has the code of a refusal", async () => {
    const { spans } = await traced(
      Effect.gen(function* () {
        const { next, say } = yield* open(() =>
          Effect.fail(new Duplex.AskRefused({ code: -32000, message: "secret789" })),
        );
        yield* say(ask);
        yield* next;
      }),
    );
    expect(spans.map(({ attributes }) => attributes)).toEqual([
      {
        "rpc.system.name": "jsonrpc",
        "rpc.method": "session/permission",
        "rpc.response.status_code": "-32000",
        "error.type": "AskRefused",
      },
    ]);
  });
});

test("the span of an ask that crashes, or that the peer cancels, ends", async () => {
  const { native } = await traced(
    Effect.gen(function* () {
      const crashing = yield* open(() => {
        throw new Error("secret789");
      });
      yield* crashing.say(ask);
      expect((yield* crashing.next).error.code).toBe(-32603);
      const waiting = yield* open(() => Effect.never);
      yield* waiting.say(ask);
      yield* Effect.sleep(10);
      yield* waiting.say({ jsonrpc: "2.0", method: "$/cancel", params: { id: "a" } });
      expect((yield* waiting.next).error.code).toBe(-32800);
    }),
  );
  expect(native.map(({ status }) => status._tag)).toEqual(["Ended", "Ended"]);
});

/** One call and one handled ask. */
const both = Effect.gen(function* () {
  const { on, next, say } = yield* open();
  const call = yield* Effect.forkChild(on(prompt(params)));
  yield* say({ jsonrpc: "2.0", id: (yield* next).id, result: { token: "secret456" } });
  yield* Fiber.join(call);
  yield* say(ask);
  yield* next;
});

test("debug logs both, with their secrets redacted", async () => {
  const logged: unknown[] = [];
  await Effect.runPromise(
    both.pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          TelemetryDebug.layer,
          Logger.layer([Logger.make(({ message }) => logged.push(message))]),
        ),
      ),
      Effect.provideService(References.MinimumLogLevel, "Debug"),
    ),
  );
  const text = JSON.stringify(logged);
  for (const name of ["call Test.Prompt", "ok Test.Prompt", "call Test.Permission"]) {
    expect(text).toContain(name);
  }
  expect(text).toContain("my prompt");
  expect(text).not.toContain("secret");
});

test("metrics tell a call from a handled ask", async () => {
  const histogram = (side: "client" | "server", method: string) =>
    Metric.value(
      Metric.withAttributes(
        Metric.histogram(`rpc.${side}.call.duration`, {
          description: `Duration of ${side === "client" ? "outbound" : "inbound"} RPC calls.`,
          boundaries: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10],
        }),
        { "rpc.system.name": "jsonrpc", "rpc.method": method },
      ),
    );
  const counts = await Effect.runPromise(
    both.pipe(
      Effect.andThen(
        Effect.all([
          histogram("client", "session/prompt"),
          histogram("server", "session/permission"),
          histogram("client", "session/permission"),
        ]),
      ),
      Effect.map((values) => values.map(({ count }) => count)),
      Effect.scoped,
      Effect.provide(TelemetryMetrics.layer),
    ),
  );
  expect(counts).toEqual([1, 1, 0]);
});
