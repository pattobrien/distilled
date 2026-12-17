import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import * as API from "../src/api.ts";
import { connect } from "../src/connect.ts";
import { API_ERRORS, InternalServerError, InvalidInput } from "../src/errors.ts";
import * as MaxMessageBytes from "../src/max-message-bytes.ts";
import { restProtocol, type RestErrorInfo, type RestParseErrorInfo } from "../src/protocol-rest.ts";
import * as S from "../src/schema.ts";
import * as T from "../src/trait.ts";

class TestCreds extends Context.Service<TestCreds, { readonly host: string }>()(
  "ConnectTest/Creds",
) {}

class TestUnknownError extends Schema.TaggedError<TestUnknownError>()("TestUnknownError", {
  info: Schema.Unknown,
}) {}

class TestParseError extends Schema.TaggedError<TestParseError>()("TestParseError", {
  info: Schema.Unknown,
}) {}

class CommandNotFound extends T.applyErrorMatchers(
  Schema.TaggedError<CommandNotFound>()("CommandNotFound", {
    message: Schema.String,
    body: Schema.Unknown,
  }),
  [{ status: 404, body: { "/code": "not_found" } }],
) {}

const Protocol = restProtocol({
  credentials: Effect.gen(function* () {
    return yield* TestCreds;
  }),
  baseUrl: (creds: { readonly host: string }) => `https://${creds.host}`,
  headers: () => ({}),
  emptyJsonBody: true,
  unknownError: (info: RestErrorInfo) => new TestUnknownError({ info }),
  parseError: (info: RestParseErrorInfo) => new TestParseError({ info }),
});

const Chunk = S.Struct({
  data: S.optional(S.String),
  exitCode: S.optional(S.Number.pipe(T.Body("exit_code"))),
});

const runCommand = API.makeStreaming(() => ({
  input: S.Struct({ instanceId: S.String.pipe(T.Body("instance_id")) }).pipe(
    T.Http({ method: "POST", uri: "/cmd.v1.CommandService/RunCommand" }),
  ),
  output: S.Struct({ items: S.Array(Chunk) }),
  errors: [CommandNotFound],
  serviceErrors: API_ERRORS,
  protocol: Protocol,
  framing: connect,
}));

const frame = (flags: number, json: unknown): Uint8Array => {
  const payload = new TextEncoder().encode(JSON.stringify(json));
  const out = new Uint8Array(5 + payload.length);
  out[0] = flags;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
};

const body = (...frames: Uint8Array[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const f of frames) {
          for (let i = 0; i < f.length; i += 3) controller.enqueue(f.subarray(i, i + 3));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/connect+json" } },
  );

const layers = (respond: () => Response, sent: HttpClientRequest.HttpClientRequest[] = []) =>
  Layer.mergeAll(
    Layer.succeed(TestCreds, { host: "api.test" }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          sent.push(request);
          return HttpClientResponse.fromWeb(request, respond());
        }),
      ),
    ),
  );

const env = (respond: () => Response) => layers(respond);

const collect = (respond: () => Response, extra: Layer.Layer<never> = Layer.empty) =>
  Effect.runPromise(
    Stream.runCollect(runCommand.stream({ instanceId: "i-1" })).pipe(
      Effect.provide(Layer.merge(env(respond), extra)),
    ),
  );

const failure = (
  effect: Effect.Effect<unknown, unknown, TestCreds | HttpClient.HttpClient>,
  respond: () => Response,
  extra: Layer.Layer<never> = Layer.empty,
) => Effect.runPromise(Effect.flip(effect).pipe(Effect.provide(Layer.merge(env(respond), extra))));

const streamed = Stream.runCollect(runCommand.stream({ instanceId: "i-1" }));

const ok = () => body(frame(0, { data: "1" }), frame(0, { data: "2", exit_code: 0 }), frame(2, {}));

describe("connect framing", () => {
  test("sends the request as one application/connect+json envelope", async () => {
    const sent: HttpClientRequest.HttpClientRequest[] = [];
    await Effect.runPromise(streamed.pipe(Effect.provide(layers(ok, sent))));
    const request = sent[0]!;
    expect(request.headers["content-type"]).toBe("application/connect+json");
    const sentBody = request.body;
    if (sentBody._tag !== "Uint8Array") throw new Error(`sent a ${sentBody._tag} body`);
    expect(sentBody.body[0]).toBe(0);
    const length = new DataView(sentBody.body.buffer, sentBody.body.byteOffset).getUint32(1);
    expect(JSON.parse(new TextDecoder().decode(sentBody.body.subarray(5, 5 + length)))).toEqual({
      instance_id: "i-1",
    });
  });

  test(".stream emits each message, decoded, across chunk boundaries", async () => {
    expect(Array.from(await collect(ok))).toEqual([{ data: "1" }, { data: "2", exitCode: 0 }]);
  });

  test("calling the operation returns its stream", async () => {
    const result = await Effect.runPromise(
      Stream.runCollect(runCommand({ instanceId: "i-1" })).pipe(Effect.provide(env(ok))),
    );
    expect(Array.from(result)).toEqual([{ data: "1" }, { data: "2", exitCode: 0 }]);
  });

  test("an end-of-stream error fails with the operation's typed error", async () => {
    const error = await failure(streamed, () =>
      body(
        frame(0, { data: "1" }),
        frame(2, { error: { code: "not_found", message: "no such container" } }),
      ),
    );
    expect(error).toBeInstanceOf(CommandNotFound);
    expect(error).toMatchObject({ message: "no such container" });
  });

  test("an end-of-stream error with no declared class falls back by its code's status", async () => {
    const error = await failure(Stream.runCollect(runCommand({ instanceId: "i-1" })), () =>
      body(frame(2, { error: { code: "internal", message: "boom" } })),
    );
    expect(error).toBeInstanceOf(InternalServerError);
  });

  test("a body that ends without the end-of-stream envelope fails with the parse error", async () => {
    const error = await failure(streamed, () => body(frame(0, { data: "1" })));
    expect(error).toBeInstanceOf(TestParseError);
  });

  test("an envelope over the MaxMessageBytes limit fails before it is buffered", async () => {
    const error = await failure(streamed, ok, MaxMessageBytes.of(4));
    expect(error).toBeInstanceOf(TestParseError);
  });

  test("the call's own maxMessageBytes sets the limit and is not sent", async () => {
    const sent: HttpClientRequest.HttpClientRequest[] = [];
    const input = { instanceId: "i-1", maxMessageBytes: 4 };
    const error = await Effect.runPromise(
      Effect.flip(Stream.runCollect(runCommand.stream(input))).pipe(
        Effect.provide(layers(ok, sent)),
      ),
    );
    expect(error).toBeInstanceOf(TestParseError);
    const sentBody = sent[0]!.body;
    if (sentBody._tag !== "Uint8Array") throw new Error(`sent a ${sentBody._tag} body`);
    expect(JSON.parse(new TextDecoder().decode(sentBody.body.subarray(5)))).toEqual({
      instance_id: "i-1",
    });
  });

  test("an invalid maxMessageBytes fails with InvalidInput before sending", async () => {
    const sent: HttpClientRequest.HttpClientRequest[] = [];
    const input = { instanceId: "i-1", maxMessageBytes: 0 };
    const error = await Effect.runPromise(
      Effect.flip(Stream.runCollect(runCommand(input))).pipe(Effect.provide(layers(ok, sent))),
    );
    expect(error).toBeInstanceOf(InvalidInput);
    expect(sent).toHaveLength(0);
  });

  test("a failed status before the stream decodes as a unary error", async () => {
    const error = await failure(
      streamed,
      () =>
        new Response(JSON.stringify({ code: "not_found", message: "gone" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    );
    expect(error).toBeInstanceOf(CommandNotFound);
  });
});
