import * as Category from "@distilled.cloud/core/category";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Pull from "effect/Pull";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { AnthropicOpContext, AnthropicOpError } from "./protocol.ts";
import * as Retry from "./retry.ts";
import {
  type CodeChannelStreamEvent,
  streamChannelMessages,
} from "./unstable-services/code_channels.ts";
import {
  type CodeSessionStreamEvent,
  listSessionEvents,
  streamSessionEvents,
} from "./unstable-services/code_sessions.ts";

export interface FollowOptions {
  readonly stallTimeout?: Duration.Input | undefined;
  readonly reconnect?: Schedule.Schedule<unknown, AnthropicOpError | undefined> | undefined;
}

export interface FollowChannelMessagesInput extends FollowOptions {
  readonly channel_id: string;
  readonly thread_id?: string | undefined;
  readonly after?: string | undefined;
}

export interface FollowSessionEventsInput extends FollowOptions {
  readonly session_id: string;
  readonly after?: number | undefined;
}

export type Followed<Event, Position> =
  | { readonly _tag: "Connected"; readonly attempt: number; readonly restarted: boolean }
  | { readonly _tag: "Event"; readonly event: Event; readonly position: Position };

const DEFAULT_STALL_TIMEOUT: Duration.Duration = /*@__PURE__*/ Duration.seconds(35);

const defaultReconnect: Schedule.Schedule<unknown> = /*@__PURE__*/ Schedule.exponential(
  "1 second",
).pipe(Schedule.jittered, /*@__PURE__*/ Retry.capped(/*@__PURE__*/ Duration.seconds(30)));

interface Source<Event, Position> {
  readonly beginning: Position;
  readonly open: (position: Position) => Stream.Stream<Event, AnthropicOpError, AnthropicOpContext>;
  readonly positionOf: (event: Event) => Position | undefined;
  readonly skippedBefore: (
    event: Event,
    last: Position,
  ) => Stream.Stream<Event, AnthropicOpError, AnthropicOpContext>;
  readonly isRepeated: (position: Position, last: Position) => boolean;
  readonly startedOver: (headers: Headers.Headers) => boolean;
  readonly isKnown: (
    position: Position,
  ) => Effect.Effect<boolean, AnthropicOpError, AnthropicOpContext>;
}

const failingWhenStalled = (
  client: HttpClient.HttpClient,
  stallTimeout: Duration.Duration,
): HttpClient.HttpClient =>
  HttpClient.transform(client, (opening, request) => {
    const stalled = (description: string) =>
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          description: `${description} ${Duration.format(stallTimeout)}`,
        }),
      });
    return opening.pipe(
      Effect.timeoutOrElse({
        duration: stallTimeout,
        orElse: () => Effect.fail(stalled("no response within")),
      }),
      Effect.map((response): HttpClientResponse.HttpClientResponse =>
        Object.create(response, {
          stream: {
            get: () =>
              Stream.timeoutOrElse(response.stream, {
                duration: stallTimeout,
                orElse: () => Stream.fail(stalled("no bytes for")),
              }),
          },
          text: {
            get: () =>
              Effect.timeoutOrElse(response.text, {
                duration: stallTimeout,
                orElse: () => Effect.fail(stalled("the body did not end within")),
              }),
          },
        }),
      ),
    );
  });

const isGone = (error: AnthropicOpError | undefined): boolean =>
  error?._tag === "UnknownAnthropicError" && error.status === 410;

const isDrop = (error: AnthropicOpError): boolean =>
  Category.isTransientError(error) ||
  (HttpClientError.isHttpClientError(error) &&
    (error.reason._tag === "DecodeError" || error.reason._tag === "EmptyBodyError"));

const retryAfterOf = (error: AnthropicOpError | undefined): Duration.Duration =>
  error !== undefined && "retryAfter" in error && Duration.isDuration(error.retryAfter)
    ? error.retryAfter
    : Duration.zero;

const follow = <Event, Position>(
  source: Source<Event, Position>,
  after: Position | undefined,
  options: FollowOptions,
): Stream.Stream<Followed<Event, Position>, AnthropicOpError, AnthropicOpContext> =>
  Stream.callback<Followed<Event, Position>, AnthropicOpError, AnthropicOpContext>((queue) =>
    Effect.gen(function* () {
      const stallTimeout = Duration.fromInputUnsafe(options.stallTimeout ?? DEFAULT_STALL_TIMEOUT);
      const backoff = Schedule.toStep(options.reconnect ?? defaultReconnect);
      const client = failingWhenStalled(yield* HttpClient.HttpClient, stallTimeout);
      const resume: {
        position: Position;
        unverified: boolean;
        restarted: boolean;
        healthyFrom: number;
      } = {
        position: after ?? source.beginning,
        unverified: after !== undefined && after !== source.beginning,
        restarted: false,
        healthyFrom: Infinity,
      };
      const startOver = () => {
        resume.position = source.beginning;
        resume.restarted = true;
      };

      const connect = Effect.fnUntraced(
        function* (attempt: number) {
          if (resume.unverified) {
            if (!(yield* source.isKnown(resume.position))) startOver();
            resume.unverified = false;
          }
          const announce = (response: HttpClientResponse.HttpClientResponse) =>
            Effect.gen(function* () {
              if (response.status < 200 || response.status >= 300) return;
              if (resume.position !== source.beginning && source.startedOver(response.headers)) {
                startOver();
              }
              const { restarted } = resume;
              resume.restarted = false;
              resume.healthyFrom =
                (yield* Clock.currentTimeMillis) + Duration.toMillis(stallTimeout);
              yield* Queue.offer(queue, { _tag: "Connected", attempt, restarted });
            });
          const deliver = (event: Event) =>
            Effect.suspend(() => {
              const position = source.positionOf(event);
              if (position !== undefined) {
                if (source.isRepeated(position, resume.position)) return Effect.void;
                resume.position = position;
              }
              return Queue.offer(queue, { _tag: "Event", event, position: resume.position });
            });
          yield* source.open(resume.position).pipe(
            Stream.runForEach((event) =>
              source
                .skippedBefore(event, resume.position)
                .pipe(
                  Stream.runForEach(deliver),
                  Effect.provideService(HttpClient.HttpClient, client),
                  Effect.andThen(deliver(event)),
                ),
            ),
            Effect.provideService(HttpClient.HttpClient, HttpClient.tap(client, announce)),
          );
        },
        Effect.provideService(HttpClient.HttpClient, client),
      );

      let nextDelay = yield* backoff;
      for (let attempt = 1; ; attempt++) {
        const error = yield* Effect.match(connect(attempt), {
          onFailure: (error) => error,
          onSuccess: () => undefined,
        });
        if (isGone(error) && resume.position !== source.beginning) {
          startOver();
          continue;
        }
        if (error !== undefined && !isDrop(error)) return yield* Effect.fail(error);

        const now = yield* Clock.currentTimeMillis;
        if (now >= resume.healthyFrom) nextDelay = yield* backoff;
        resume.healthyFrom = Infinity;
        const delay = yield* nextDelay(now, error).pipe(
          Effect.map(([, delay]) => delay),
          Pull.catchDone(() => Effect.succeed(undefined)),
        );
        if (delay === undefined) {
          return error === undefined ? yield* Queue.end(queue) : yield* Effect.fail(error);
        }
        yield* Effect.sleep(Duration.max(delay, retryAfterOf(error)));
      }
    }),
  );

const STREAM_FROM_HEADER = "x-ccr-channel-stream-from";

export const followChannelMessages = ({
  channel_id,
  thread_id,
  after,
  ...options
}: FollowChannelMessagesInput): Stream.Stream<
  Followed<CodeChannelStreamEvent, string | undefined>,
  AnthropicOpError,
  AnthropicOpContext
> =>
  follow<CodeChannelStreamEvent, string | undefined>(
    {
      beginning: undefined,
      open: (from_id) =>
        streamChannelMessages({
          channel_id,
          from_id,
          caught_up: true,
          scope: thread_id === undefined ? undefined : "thread",
          thread_id,
        }),
      positionOf: (event) => (event.event === "channel_message" ? event.data?.id : undefined),
      skippedBefore: () => Stream.empty,
      isRepeated: (position, last) => position === last,
      startedOver: (headers) => headers[STREAM_FROM_HEADER] === "start",
      isKnown: () => Effect.succeed(true),
    },
    after,
    options,
  );

const storedEvents = (
  session_id: string,
  after: number,
): Stream.Stream<CodeSessionStreamEvent, AnthropicOpError, AnthropicOpContext> =>
  listSessionEvents
    .items({ session_id, sort_order: "asc", cursor: String(after), limit: 200 })
    .pipe(
      Stream.provideService(Retry.Retry, { while: () => false }),
      Stream.map((data) => ({ event: "client_event", id: data.sequence_num, data })),
    );

const sequenceNumberOf = (event: CodeSessionStreamEvent): number | undefined => {
  if (event.event !== "client_event") return undefined;
  const number = Number(event.data?.sequence_num);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};

export const followSessionEvents = ({
  session_id,
  after,
  ...options
}: FollowSessionEventsInput): Stream.Stream<
  Followed<CodeSessionStreamEvent, number>,
  AnthropicOpError,
  AnthropicOpContext
> =>
  follow<CodeSessionStreamEvent, number>(
    {
      beginning: 0,
      open: (from_sequence_num) => streamSessionEvents({ session_id, from_sequence_num }),
      positionOf: sequenceNumberOf,
      skippedBefore: (event, last) => {
        if (event.event === "catch_up_truncated") return storedEvents(session_id, last);
        const next = sequenceNumberOf(event);
        return next === undefined || next <= last + 1
          ? Stream.empty
          : storedEvents(session_id, last).pipe(
              Stream.takeWhile((stored) => (sequenceNumberOf(stored) ?? next) < next),
            );
      },
      isRepeated: (position, last) => position <= last,
      startedOver: () => false,
      isKnown: (position) =>
        listSessionEvents({ session_id, sort_order: "desc", limit: 1 }).pipe(
          Retry.none,
          Effect.map(({ data }) => position <= Number(data[0]?.sequence_num ?? 0)),
        ),
    },
    after,
    options,
  );
