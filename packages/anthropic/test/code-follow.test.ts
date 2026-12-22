import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, test } from "vitest";
import { type Followed, followChannelMessages, followSessionEvents } from "../src/code-follow.ts";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";

type Answer = (response: ServerResponse, url: URL) => void;

const servers: Array<{ readonly close: () => void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const serve = async (...answers: ReadonlyArray<Answer>) => {
  const requests: string[] = [];
  const times: number[] = [];
  const closed: string[] = [];
  const server = createServer((request: IncomingMessage, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const call = `${url.pathname.split("/").at(-1)}${url.search}`;
    const answer = answers[requests.length];
    requests.push(call);
    times.push(performance.now());
    response.on("close", () => closed.push(call));
    if (answer === undefined) response.writeHead(500).end();
    else answer(response, url);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const run = <A, E>(effect: Effect.Effect<A, E, AnthropicOpContext>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide([
          FetchHttpClient.layer,
          credentials({
            authToken: Redacted.make("token"),
            apiBaseUrl: `http://127.0.0.1:${address.port}`,
          }),
        ]),
      ),
    );
  return { requests, times, closed, run };
};

const open = (response: ServerResponse, headers: Record<string, string> = {}) => {
  response.writeHead(200, { "content-type": "text/event-stream", ...headers });
  response.write(":keepalive\n\n");
};
const send = (response: ServerResponse, event: string, data: unknown, id?: string | number) =>
  response.write(
    `event: ${event}\n${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(data)}\n\n`,
  );
const sendNumbered = (response: ServerResponse, ...numbers: ReadonlyArray<number>) => {
  for (const number of numbers) {
    send(response, "client_event", { sequence_num: String(number) }, number);
  }
};
const reset = (response: ServerResponse) =>
  setTimeout(() => response.socket?.resetAndDestroy(), 20);

const numbered =
  (...numbers: ReadonlyArray<number>): Answer =>
  (response) => {
    open(response);
    sendNumbered(response, ...numbers);
  };
const numberedThen =
  (end: (response: ServerResponse) => void, ...numbers: ReadonlyArray<number>): Answer =>
  (response, url) => {
    numbered(...numbers)(response, url);
    end(response);
  };
const messages =
  (from: string, ...ids: ReadonlyArray<string>): Answer =>
  (response) => {
    open(response, { "x-ccr-channel-stream-from": from });
    for (const id of ids) send(response, "channel_message", { id }, id);
  };
const messagesThenEnd =
  (from: string, ...ids: ReadonlyArray<string>): Answer =>
  (response, url) => {
    messages(from, ...ids)(response, url);
    response.end();
  };
const newest =
  (number?: number): Answer =>
  (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    const data = number === undefined ? [] : [{ sequence_num: String(number) }];
    response.end(JSON.stringify({ data }));
  };
const refuse =
  (status: number, headers: Record<string, string> = {}): Answer =>
  (response) => {
    response.writeHead(status, headers).end("refused");
  };

const fast = { stallTimeout: "2 seconds", reconnect: Schedule.spaced("10 millis") } as const;

const show = (item: Followed<{ readonly event: string }, string | number | undefined>): string =>
  item._tag === "Connected"
    ? `connected ${item.attempt}${item.restarted ? " restarted" : ""}`
    : `${item.event.event} @${item.position}`;

const take = <E, R>(
  count: number,
  stream: Stream.Stream<Followed<{ readonly event: string }, string | number | undefined>, E, R>,
) => stream.pipe(Stream.take(count), Stream.map(show), Stream.runCollect);

const session = (input: Partial<Parameters<typeof followSessionEvents>[0]> = {}) =>
  followSessionEvents({ session_id: "session", ...fast, ...input });
const channel = (input: Partial<Parameters<typeof followChannelMessages>[0]> = {}) =>
  followChannelMessages({ channel_id: "channel", ...fast, ...input });

describe("a dropped stream resumes after the last numbered event", () => {
  test.each<[string, (response: ServerResponse) => void, object]>([
    ["a clean end", (response) => response.end(), {}],
    ["a reset", reset, {}],
    ["silence", () => {}, { stallTimeout: "150 millis" }],
  ])("after %s", async (_, end, options) => {
    const { run, requests, closed } = await serve(numberedThen(end, 1, 2), numbered(2, 3, 4));
    expect(await run(take(6, session(options)))).toEqual([
      "connected 1",
      "client_event @1",
      "client_event @2",
      "connected 2",
      "client_event @3",
      "client_event @4",
    ]);
    expect(requests).toEqual(["stream?from_sequence_num=0", "stream?from_sequence_num=2"]);
    await expect.poll(() => closed).toHaveLength(2);
  });

  test("when the server never answers", async () => {
    const { run } = await serve(() => {}, numbered(1));
    expect(await run(take(2, session({ stallTimeout: "150 millis" })))).toEqual([
      "connected 2",
      "client_event @1",
    ]);
  });
});

test("keepalives keep a quiet stream open", async () => {
  const { run, requests } = await serve((response) => {
    open(response);
    const beat = setInterval(() => response.write(":keepalive\n\n"), 50);
    setTimeout(() => {
      clearInterval(beat);
      sendNumbered(response, 1);
    }, 700);
  });
  expect(await run(take(2, session({ stallTimeout: "300 millis" })))).toEqual([
    "connected 1",
    "client_event @1",
  ]);
  expect(requests).toHaveLength(1);
});

test("a quiet stream is announced before its first event", async () => {
  const { run } = await serve((response) => open(response));
  expect(await run(take(1, session()))).toEqual(["connected 1"]);
});

test("a slow reader does not look like a stall", async () => {
  const { run, requests } = await serve((response) => {
    open(response);
    const beat = setInterval(() => response.write(":keepalive\n\n"), 30);
    response.on("close", () => clearInterval(beat));
    sendNumbered(response, ...Array.from({ length: 40 }, (_, index) => index + 1));
  });
  const slow = session({ stallTimeout: "200 millis" }).pipe(
    Stream.tap(() => Effect.sleep("15 millis")),
  );
  expect(await run(take(41, slow))).toHaveLength(41);
  expect(requests).toHaveLength(1);
});

test("the id copied onto an unnumbered event does not move the position", async () => {
  const { run, requests } = await serve((response) => {
    open(response);
    send(response, "ephemeral_event", { event_type: "stream_event" }, 9);
    sendNumbered(response, 1);
    send(response, "session_update", { connection_status: "connected" });
    response.end();
  }, numbered(2));
  expect(await run(take(6, session()))).toEqual([
    "connected 1",
    "ephemeral_event @0",
    "client_event @1",
    "session_update @1",
    "connected 2",
    "client_event @2",
  ]);
  expect(requests[1]).toBe("stream?from_sequence_num=1");
});

test("events without an id of their own are kept", async () => {
  const { run } = await serve(
    (response) => {
      open(response);
      send(response, "client_event", { sequence_num: "1" }, 1);
      send(response, "client_event", { sequence_num: "2" });
    },
    (response) => {
      open(response);
      send(response, "channel_message", { id: "a" }, "a");
      send(response, "channel_message", { id: "b" });
    },
  );
  expect(await run(take(3, session()))).toEqual([
    "connected 1",
    "client_event @1",
    "client_event @2",
  ]);
  expect(await run(take(3, channel()))).toEqual([
    "connected 1",
    "channel_message @a",
    "channel_message @b",
  ]);
});

describe("a refused open", () => {
  test("waits for retry-after on a 429", async () => {
    const { run, times } = await serve(refuse(429, { "retry-after": "1" }), numbered(1));
    expect(await run(take(2, session()))).toEqual(["connected 2", "client_event @1"]);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(990);
  });

  test("is tried again on a 503", async () => {
    const { run } = await serve(refuse(503), refuse(503), numbered(1));
    expect(await run(take(1, session()))).toEqual(["connected 3"]);
  });

  test("is tried again when its body never ends", async () => {
    const { run, closed } = await serve((response) => {
      response.writeHead(503);
      response.write("x");
    }, numbered(1));
    expect(await run(take(2, session({ stallTimeout: "150 millis" })))).toEqual([
      "connected 2",
      "client_event @1",
    ]);
    await expect.poll(() => closed).toHaveLength(2);
  });

  test.each([
    [400, "BadRequest"],
    [401, "Unauthorized"],
    [403, "Forbidden"],
    [404, "NotFound"],
  ])("fails for good on a %i", async (status, tag) => {
    const { run, requests } = await serve(refuse(status));
    const failure = await run(Effect.flip(Stream.runDrain(session())));
    expect(failure).toMatchObject({ _tag: tag });
    expect(requests).toHaveLength(1);
  });

  test("fails for good on a 410 without a position", async () => {
    const { run, requests } = await serve(refuse(410));
    const failure = await run(Effect.flip(Stream.runDrain(session())));
    expect(failure).toMatchObject({ status: 410 });
    expect(requests).toHaveLength(1);
  });

  test("fails with the last error when the schedule ends", async () => {
    const { run, requests } = await serve(refuse(503), refuse(503), refuse(503));
    const following = session({ reconnect: Schedule.recurs(2) });
    expect(await run(Effect.flip(Stream.runDrain(following)))).toMatchObject({
      _tag: "ServiceUnavailable",
    });
    expect(requests).toHaveLength(3);
  });
});

test("the stream ends when the schedule ends after a clean end", async () => {
  const { run } = await serve(numberedThen((response) => response.end(), 1));
  const following = session({ reconnect: Schedule.recurs(0) });
  expect(await run(take(9, following))).toEqual(["connected 1", "client_event @1"]);
});

describe("a session position that cannot be used", () => {
  test("restarts after a 410", async () => {
    const { run, requests } = await serve(
      numberedThen((response) => response.end(), 1, 2),
      refuse(410),
      refuse(503),
      numbered(1, 2, 3),
    );
    expect(await run(take(7, session()))).toEqual([
      "connected 1",
      "client_event @1",
      "client_event @2",
      "connected 4 restarted",
      "client_event @1",
      "client_event @2",
      "client_event @3",
    ]);
    expect(requests[3]).toBe("stream?from_sequence_num=0");
  });

  test.each([[newest(3)], [newest()]])(
    "restarts when it is past the newest event",
    async (list) => {
      const { run, requests } = await serve(list, numbered(1));
      expect(await run(take(2, session({ after: 4 })))).toEqual([
        "connected 1 restarted",
        "client_event @1",
      ]);
      expect(requests).toEqual(["events?limit=1&sort_order=desc", "stream?from_sequence_num=0"]);
    },
  );

  test("is checked once, and kept when it is the newest event", async () => {
    const { run, requests } = await serve(
      newest(4),
      numberedThen((response) => response.end(), 5),
      numbered(6),
    );
    expect(await run(take(4, session({ after: 4 })))).toEqual([
      "connected 1",
      "client_event @5",
      "connected 2",
      "client_event @6",
    ]);
    expect(requests.slice(1)).toEqual(["stream?from_sequence_num=4", "stream?from_sequence_num=5"]);
  });

  test.each<[string, Answer]>([
    ["fails", refuse(503)],
    [
      "never ends",
      (response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"data":[');
      },
    ],
  ])("is checked again when the check %s", async (_, answer) => {
    const { run, requests } = await serve(answer, newest(4), numbered(5));
    const following = session({ after: 4, stallTimeout: "150 millis" });
    expect(await run(take(1, following))).toEqual(["connected 2"]);
    expect(requests).toHaveLength(3);
  });
});

describe("skipped numbered events", () => {
  const stored =
    (numbers: ReadonlyArray<number>, next_cursor?: string): Answer =>
    (response) => {
      response.writeHead(200, { "content-type": "application/json" });
      const data = numbers.map((number) => ({ sequence_num: String(number) }));
      response.end(JSON.stringify({ data, next_cursor }));
    };

  test("are read from the list after catch_up_truncated", async () => {
    const { run, requests } = await serve(
      numberedThen((response) => {
        send(response, "catch_up_truncated", {});
        sendNumbered(response, 3, 4, 5);
      }, 1),
      stored([2, 3], "3"),
      stored([4]),
    );
    expect(await run(take(7, session()))).toEqual([
      "connected 1",
      "client_event @1",
      "client_event @2",
      "client_event @3",
      "client_event @4",
      "catch_up_truncated @4",
      "client_event @5",
    ]);
    expect(requests.slice(1)).toEqual([
      "events?limit=200&sort_order=asc&cursor=1",
      "events?limit=200&sort_order=asc&cursor=3",
    ]);
  });

  test("are read from the list after a jump in the numbers", async () => {
    const { run } = await serve(numbered(1, 4, 5), stored([2, 3, 4, 5]));
    expect(await run(take(6, session()))).toEqual([
      "connected 1",
      "client_event @1",
      "client_event @2",
      "client_event @3",
      "client_event @4",
      "client_event @5",
    ]);
  });

  test("are not lost when the list call fails", async () => {
    const { run, requests } = await serve(
      numbered(1, 3),
      (response) => response.socket?.resetAndDestroy(),
      numbered(2, 3),
    );
    const following = session();
    expect(await run(take(5, following))).toEqual([
      "connected 1",
      "client_event @1",
      "connected 2",
      "client_event @2",
      "client_event @3",
    ]);
    expect(requests[2]).toBe("stream?from_sequence_num=1");
  });
});

describe("a project", () => {
  test("resumes after the last message", async () => {
    const { run, requests } = await serve(
      (response) => {
        messages("start", "a", "b")(response, new URL("http://localhost"));
        send(response, "channel_message_updated", { id: "a" });
        response.end();
      },
      messages("from_id", "c"),
    );
    expect(await run(take(6, channel()))).toEqual([
      "connected 1",
      "channel_message @a",
      "channel_message @b",
      "channel_message_updated @b",
      "connected 2",
      "channel_message @c",
    ]);
    expect(requests).toEqual(["stream?caught_up=true", "stream?from_id=b&caught_up=true"]);
  });

  test("reports a replay from the start once", async () => {
    const { run, requests } = await serve(
      messagesThenEnd("start"),
      messagesThenEnd("start", "a"),
      messages("from_id", "b"),
    );
    expect(await run(take(5, channel({ after: "deleted" })))).toEqual([
      "connected 1 restarted",
      "connected 2",
      "channel_message @a",
      "connected 3",
      "channel_message @b",
    ]);
    expect(requests).toEqual([
      "stream?from_id=deleted&caught_up=true",
      "stream?caught_up=true",
      "stream?from_id=a&caught_up=true",
    ]);
  });

  test("restarts after a 410", async () => {
    const { run } = await serve(refuse(410), messages("start", "a"));
    expect(await run(take(2, channel({ after: "old" })))).toEqual([
      "connected 2 restarted",
      "channel_message @a",
    ]);
  });

  test("keeps to the thread on every connection", async () => {
    const { run, requests } = await serve(
      (response, url) => {
        messages("start", "a", "b")(response, url);
        reset(response);
      },
      messagesThenEnd("from_id", "c"),
      refuse(410),
      messages("start", "a"),
    );
    expect(await run(take(7, channel({ thread_id: "thread" })))).toEqual([
      "connected 1",
      "channel_message @a",
      "channel_message @b",
      "connected 2",
      "channel_message @c",
      "connected 4 restarted",
      "channel_message @a",
    ]);
    expect(requests).toEqual([
      "stream?caught_up=true&scope=thread&thread_id=thread",
      "stream?from_id=b&caught_up=true&scope=thread&thread_id=thread",
      "stream?from_id=c&caught_up=true&scope=thread&thread_id=thread",
      "stream?caught_up=true&scope=thread&thread_id=thread",
    ]);
  });
});

describe("closing the caller's stream", () => {
  const countingSleeps = () => {
    const sleeping = { count: 0, most: 0 };
    const counted = Effect.map(Clock.Clock, (clock): Clock.Clock => ({
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      sleep: (duration) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            sleeping.count++;
            sleeping.most = Math.max(sleeping.most, sleeping.count);
          }),
          () => clock.sleep(duration),
          () => Effect.sync(() => sleeping.count--),
        ),
    }));
    return { sleeping, counted };
  };

  test.each<[string, Answer, object]>([
    ["while it is quiet", numbered(1), {}],
    ["while it waits to reconnect", refuse(503), { reconnect: Schedule.spaced("1 hour") }],
    ["while it opens", () => {}, {}],
  ])("closes the connection and leaves no timer %s", async (_, answer, options) => {
    const { run, requests, closed } = await serve(answer);
    const { sleeping, counted } = countingSleeps();
    await run(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Stream.runDrain(session(options)));
        yield* Effect.promise(() => wait(150));
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provideServiceEffect(Clock.Clock, counted)),
    );
    expect(sleeping.most).toBeGreaterThan(0);
    expect(sleeping.count).toBe(0);
    await expect.poll(() => closed).toHaveLength(1);
    await wait(100);
    expect(requests).toHaveLength(1);
  });
});
