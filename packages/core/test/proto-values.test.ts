import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import * as API from "../src/api.ts";
import { API_ERRORS } from "../src/errors.ts";
import { paginateCursor } from "../src/pagination.ts";
import {
  decodeMessageOrThrow,
  encodeMessageOrThrow,
  frame,
  unframeOrThrow,
  type ProtoDescriptors,
} from "../src/protobuf.ts";
import { grpcProtocol } from "../src/protocol-grpc.ts";
import { restProtocol, SensitiveValue } from "../src/protocol-rest.ts";
import * as ResponseValidation from "../src/response-validation.ts";
import * as S from "../src/schema-lite.ts";
import * as T from "../src/trait.ts";

const descriptors: ProtoDescriptors = {
  messages: {
    "t.Message": [
      [1, "id", "string"],
      [2, "data", "bytes"],
      [3, "chunks", "bytes", 0, 1],
      [4, "files", "map", ["string", "bytes"]],
      [5, "key", "bytes"],
    ],
  },
  enums: {},
  methods: {
    "/t.Svc/Echo": ["t.Message", "t.Message"],
    "/t.Svc/Watch": ["t.Message", "t.Message", 1],
  },
};

const Message: S.Schema<MessageOut> = S.Struct({
  id: S.String.pipe(S.withDecodingDefaultKey("")),
  data: S.Uint8ArrayFromBase64.pipe(S.withDecodingDefaultKey("")),
  chunks: S.Array(S.Uint8ArrayFromBase64).pipe(S.withDecodingDefaultKey([])),
  files: S.Record(S.String, S.Uint8ArrayFromBase64).pipe(S.withDecodingDefaultKey({})),
  key: S.Uint8ArrayFromBase64.pipe(SensitiveValue(), S.withDecodingDefaultKey("")),
});

const MessageInput = (uri: string): S.Schema<MessageIn> =>
  S.Struct({
    id: S.optional(S.String),
    data: S.optional(S.Uint8ArrayFromBase64),
    chunks: S.optional(S.Array(S.Uint8ArrayFromBase64)),
    files: S.optional(S.Record(S.String, S.Uint8ArrayFromBase64)),
  }).pipe(T.Http({ method: "POST", uri }));

interface MessageIn {
  readonly id?: string;
  readonly data?: Uint8Array;
  readonly chunks?: ReadonlyArray<Uint8Array>;
  readonly files?: Readonly<Record<string, Uint8Array>>;
}

interface MessageOut {
  readonly id: string;
  readonly data: Uint8Array;
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly files: Readonly<Record<string, Uint8Array>>;
  readonly key: Redacted.Redacted<Uint8Array>;
}

const bytes = (...values: number[]) => new Uint8Array(values);
const utf8 = (text: string) => new TextEncoder().encode(text);

class Creds extends Context.Service<Creds, { readonly host: string }>()("ProtoValues/Creds") {}

class TestUnknownError extends Schema.TaggedError<TestUnknownError>()("TestUnknownError", {
  info: Schema.Unknown,
}) {}

class TestParseError extends Schema.TaggedError<TestParseError>()("TestParseError", {
  info: Schema.Unknown,
}) {}

const options = {
  credentials: Effect.gen(function* () {
    return yield* Creds;
  }),
  baseUrl: (creds: { readonly host: string }) => `https://${creds.host}`,
  headers: () => ({}),
  unknownError: (info: unknown) => new TestUnknownError({ info }),
  parseError: (info: unknown) => new TestParseError({ info }),
};

const Connect = restProtocol({ ...options, emptyJsonBody: true });
const Grpc = grpcProtocol({ ...options, descriptors, web: true });

const echo = API.make(() => ({
  input: MessageInput("/t.Svc/Echo"),
  output: Message,
  errors: [],
  serviceErrors: API_ERRORS,
  protocol: Connect,
}));

const grpcEcho = API.make(() => ({
  input: MessageInput("/t.Svc/Echo"),
  output: Message,
  errors: [],
  serviceErrors: API_ERRORS,
  protocol: Grpc,
}));

const Items: S.Schema<{ readonly items: ReadonlyArray<MessageOut> }> = S.Struct({
  items: S.Array(Message),
});

const grpcWatch = API.makeStreaming(() => ({
  input: MessageInput("/t.Svc/Watch"),
  output: Items,
  errors: [],
  serviceErrors: API_ERRORS,
  protocol: Grpc,
}));

const QueryInput: S.Schema<{ readonly data?: Uint8Array }> = S.Struct({
  data: S.optional(S.Uint8ArrayFromBase64).pipe(T.Query("data")),
}).pipe(T.Http({ method: "GET", uri: "/t.Svc/Get" }));

const queried = API.make(() => ({
  input: QueryInput,
  output: Message,
  errors: [],
  serviceErrors: API_ERRORS,
  protocol: Connect,
}));

const sentBytes = (request: HttpClientRequest.HttpClientRequest): Uint8Array => {
  const body = request.body;
  if (body._tag !== "Uint8Array") throw new Error(`unexpected body ${body._tag}`);
  return body.body;
};

const sentJson = (request: HttpClientRequest.HttpClientRequest): unknown =>
  JSON.parse(new TextDecoder().decode(sentBytes(request)));

/** A fake transport: records each request and answers it with `respond`. */
const serve = (
  respond: (request: HttpClientRequest.HttpClientRequest) => Response,
  sent: HttpClientRequest.HttpClientRequest[] = [],
) =>
  Layer.mergeAll(
    Layer.succeed(Creds, { host: "api.test" }),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          sent.push(request);
          return HttpClientResponse.fromWeb(request, respond(request));
        }),
      ),
    ),
  );

const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const trailers = (status: number): Uint8Array => {
  const out = frame(utf8(`grpc-status: ${status}\r\n`));
  out[0] = 0x80;
  return out;
};

const grpcWeb = (...messages: Record<string, unknown>[]) => {
  const frames = [
    ...messages.map((m) => frame(encodeMessageOrThrow(descriptors, "t.Message", m))),
    trailers(0),
  ];
  const body = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
  frames.reduce((at, f) => (body.set(f, at), at + f.length), 0);
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/grpc-web+proto" },
  });
};

const run = <A>(
  effect: Effect.Effect<A, unknown, Creds | HttpClient.HttpClient>,
  layer: Layer.Layer<Creds | HttpClient.HttpClient>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(layer), Effect.provide(ResponseValidation.additionalProperties)),
  );

describe("proto3 JSON bytes", () => {
  test("bytes go out as base64 and come back as Uint8Array", async () => {
    const sent: HttpClientRequest.HttpClientRequest[] = [];
    const reply = await run(
      echo({ id: "m", data: utf8("hi"), chunks: [bytes(0, 255)], files: { a: bytes(1, 2, 3) } }),
      serve(
        () =>
          json({ id: "m", data: "aGk=", chunks: ["AP8="], files: { a: "AQID" }, key: "c2VjcmV0" }),
        sent,
      ),
    );
    expect(sentJson(sent[0]!)).toEqual({
      id: "m",
      data: "aGk=",
      chunks: ["AP8="],
      files: { a: "AQID" },
    });
    expect(reply.data).toEqual(utf8("hi"));
    expect(reply.chunks).toEqual([bytes(0, 255)]);
    expect(reply.files).toEqual({ a: bytes(1, 2, 3) });
    expect(Redacted.value(reply.key)).toEqual(utf8("secret"));
  });

  test("URL-safe and unpadded base64 decode", async () => {
    const reply = await run(
      echo({}),
      serve(() => json({ data: "AP_-", chunks: ["AP8"] })),
    );
    expect(reply.data).toEqual(bytes(0, 255, 254));
    expect(reply.chunks).toEqual([bytes(0, 255)]);
  });

  test("an absent bytes field decodes to empty bytes", async () => {
    const reply = await run(
      echo({}),
      serve(() => json({})),
    );
    expect(reply.data).toEqual(new Uint8Array());
    expect(reply.chunks).toEqual([]);
    expect(reply.files).toEqual({});
  });

  test("bytes in the query go out as base64", async () => {
    const sent: HttpClientRequest.HttpClientRequest[] = [];
    await run(
      queried({ data: bytes(1, 2, 3) }),
      serve(() => json({}), sent),
    );
    expect(new URL(sent[0]!.url).searchParams.get("data")).toBe("AQID");
  });
});

describe("protobuf binary", () => {
  test("bytes round-trip through gRPC", async () => {
    const sent: HttpClientRequest.HttpClientRequest[] = [];
    const reply = await run(
      grpcEcho({
        data: utf8("hi"),
        chunks: [bytes(0, 255)],
        files: { a: bytes(1, 2, 3) },
      }),
      serve(() => grpcWeb({ data: "aGk=", files: { a: "AQID" }, key: "c2VjcmV0" }), sent),
    );
    const [payload] = unframeOrThrow(sentBytes(sent[0]!));
    expect(decodeMessageOrThrow(descriptors, "t.Message", payload!)).toEqual({
      id: "",
      data: "aGk=",
      chunks: ["AP8="],
      files: { a: "AQID" },
      key: "",
    });
    expect(reply.data).toEqual(utf8("hi"));
    expect(reply.files).toEqual({ a: bytes(1, 2, 3) });
    expect(Redacted.value(reply.key)).toEqual(utf8("secret"));
  });

  test("each streamed message decodes its bytes", async () => {
    const items = await run(
      Stream.runCollect(grpcWatch({})),
      serve(() => grpcWeb({ data: "AQ==" }, { data: "Ag==" })),
    );
    expect(Array.from(items, (item) => item.data)).toEqual([bytes(1), bytes(2)]);
  });

  test("each item of .stream() decodes its bytes", async () => {
    const items = await run(
      Stream.runCollect(grpcWatch.stream({})),
      serve(() => grpcWeb({ data: "AQ==" }, { data: "Ag==" })),
    );
    expect(Array.from(items, (item) => item.data)).toEqual([bytes(1), bytes(2)]);
  });
});

describe("bytes cursors", () => {
  test("cursor pagination stops at an empty bytes cursor", async () => {
    const pages: Array<Uint8Array | undefined> = [];
    const page = (input: { readonly cursor?: Uint8Array }) =>
      Effect.sync(() => {
        pages.push(input.cursor);
        return { cursor: input.cursor === undefined ? bytes(1) : new Uint8Array() };
      });
    const out = await Effect.runPromise(
      Stream.runCollect(paginateCursor(page, {}, { inputToken: "cursor", outputToken: "cursor" })),
    );
    expect(Array.from(out)).toHaveLength(2);
    expect(pages).toEqual([undefined, bytes(1)]);
  });

  test("cursor pagination stops when a bytes cursor repeats", async () => {
    const page = () => Effect.succeed({ cursor: bytes(7) });
    const out = await Effect.runPromise(
      Stream.runCollect(paginateCursor(page, {}, { inputToken: "cursor", outputToken: "cursor" })),
    );
    expect(Array.from(out)).toHaveLength(2);
  });
});
