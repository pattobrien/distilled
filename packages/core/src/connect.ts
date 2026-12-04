import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as MaxMessageBytes from "./max-message-bytes.ts";
import type { FramedBody, StreamFraming } from "./protocol-rest.ts";
import { SdkError } from "./sdk-error.ts";

const CONTENT_TYPE = "application/connect+json";
const HEADER_BYTES = 5;
const COMPRESSED = 0x01;
const END_STREAM = 0x02;

export const CONNECT_CODE_STATUS: Readonly<Record<string, number>> = {
  canceled: 499,
  unknown: 500,
  invalid_argument: 400,
  deadline_exceeded: 504,
  not_found: 404,
  already_exists: 409,
  permission_denied: 403,
  resource_exhausted: 429,
  failed_precondition: 400,
  aborted: 409,
  out_of_range: 400,
  unimplemented: 501,
  internal: 500,
  unavailable: 503,
  data_loss: 500,
  unauthenticated: 401,
};

const encoder = /*@__PURE__*/ new TextEncoder();
const decoder = /*@__PURE__*/ new TextDecoder();

export const envelope = (payload: Uint8Array): Uint8Array => {
  const frame = new Uint8Array(HEADER_BYTES + payload.length);
  new DataView(frame.buffer).setUint32(1, payload.length, false);
  frame.set(payload, HEADER_BYTES);
  return frame;
};

const bodyBytes = (body: HttpBody.HttpBody): Uint8Array | undefined => {
  switch (body._tag) {
    case "Empty":
      return encoder.encode("{}");
    case "Uint8Array":
      return body.body;
    case "Raw":
      return typeof body.body === "string" ? encoder.encode(body.body) : undefined;
    default:
      return undefined;
  }
};

const request = (
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<HttpClientRequest.HttpClientRequest, SdkError> => {
  const bytes = bodyBytes(request.body);
  return bytes === undefined
    ? Effect.fail(
        new SdkError({
          message: `a Connect stream sends one JSON message, not a ${request.body._tag} body`,
        }),
      )
    : Effect.succeed(
        request.pipe(
          HttpClientRequest.setHeader("connect-protocol-version", "1"),
          HttpClientRequest.setBody(HttpBody.uint8Array(envelope(bytes), CONTENT_TYPE)),
        ),
      );
};

interface Envelope {
  readonly end: boolean;
  readonly text: string;
}

class EnvelopeReader {
  private buf: Uint8Array = new Uint8Array(0);
  ended = false;

  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get rest(): number {
    return this.buf.length;
  }

  push(chunk: Uint8Array): Envelope[] | string {
    if (this.buf.length === 0) this.buf = chunk;
    else {
      const next = new Uint8Array(this.buf.length + chunk.length);
      next.set(this.buf);
      next.set(chunk, this.buf.length);
      this.buf = next;
    }
    const out: Envelope[] = [];
    let pos = 0;
    const view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    while (pos + HEADER_BYTES <= this.buf.length) {
      if (this.ended) return "data after the Connect end-of-stream envelope";
      const flags = this.buf[pos]!;
      const length = view.getUint32(pos + 1, false);
      if (length > this.limit) {
        return `a ${length}-byte Connect envelope is over the ${this.limit}-byte limit (maxMessageBytes)`;
      }
      if (flags & COMPRESSED) return "compressed Connect envelopes are not supported";
      if (pos + HEADER_BYTES + length > this.buf.length) break;
      const text = decoder.decode(
        this.buf.subarray(pos + HEADER_BYTES, pos + HEADER_BYTES + length),
      );
      const end = (flags & END_STREAM) !== 0;
      if (end) this.ended = true;
      out.push({ end, text });
      pos += HEADER_BYTES + length;
    }
    this.buf = this.buf.subarray(pos);
    return out;
  }
}

const parse = (text: string): { readonly json: unknown } | undefined => {
  try {
    return { json: JSON.parse(text) };
  } catch {
    return undefined;
  }
};

const errorOf = (json: unknown) =>
  Predicate.hasProperty(json, "error") && Predicate.isReadonlyObject(json.error)
    ? json.error
    : undefined;

const statusOf = (error: { readonly [key: string]: unknown }): number =>
  (typeof error.code === "string" ? CONNECT_CODE_STATUS[error.code] : undefined) ?? 500;

const messages = <Failure>(
  framed: FramedBody<Failure>,
  limit: number,
): Stream.Stream<unknown, Failure> => {
  const reader = new EnvelopeReader(limit);
  const decode = (frame: Envelope): Effect.Effect<ReadonlyArray<unknown>, Failure> => {
    const parsed = parse(frame.text);
    if (parsed === undefined) return Effect.fail(framed.invalid(frame.text));
    if (!frame.end) return Effect.map(framed.item(parsed.json, frame.text), (item) => [item]);
    const error = errorOf(parsed.json);
    return error === undefined
      ? Effect.succeed([])
      : Effect.fail(framed.error(statusOf(error), error));
  };
  const items = Stream.flatMap(framed.body, (chunk) =>
    Stream.fromIterableEffect(
      Effect.suspend(() => {
        const frames = reader.push(chunk);
        return typeof frames === "string"
          ? Effect.fail(framed.malformed(frames))
          : Effect.map(Effect.forEach(frames, decode), (decoded) => decoded.flat());
      }),
    ),
  );
  const end = Effect.suspend(() =>
    reader.ended && reader.rest === 0
      ? Effect.void
      : Effect.fail(framed.malformed("the body ended without a Connect end-of-stream envelope")),
  );
  return Stream.concat(items, Stream.drain(Stream.fromEffect(end)));
};

const stream = <Failure, Requirements>(
  open: Effect.Effect<FramedBody<Failure>, Failure, Requirements>,
): Stream.Stream<unknown, Failure, Requirements> =>
  Stream.unwrap(
    Effect.flatMap(open, (framed) =>
      Effect.map(Effect.context<never>(), (context) => {
        const limit = MaxMessageBytes.resolve(context, undefined);
        return typeof limit === "number"
          ? messages(framed, limit)
          : Stream.fail(framed.malformed(limit.invalid));
      }),
    ),
  );

export const connect: StreamFraming = {
  request,
  stream,
  call: (open) =>
    Effect.map(Stream.runCollect(stream(open)), (items) => ({ items: Array.from(items) })),
};
