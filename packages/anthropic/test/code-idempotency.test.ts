import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { defaultBudget } from "@distilled.cloud/core/retry";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";
import { createChannelRoutine } from "../src/unstable-services/code_channels.ts";
import { createSession } from "../src/unstable-services/code_sessions.ts";
import { createTrigger } from "../src/unstable-services/code_triggers.ts";

const statuses: number[] = [];
const keys: unknown[] = [];
const server = createServer(async (request, response) => {
  keys.push(JSON.parse(await text(request)).idempotency_key);
  response.writeHead(statuses.shift() ?? 200, { "content-type": "application/json" });
  response.end("{}");
});

beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  statuses.length = 0;
  keys.length = 0;
  defaultBudget.reset();
});

const run = (effect: Effect.Effect<unknown, unknown, AnthropicOpContext>) => {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return effect.pipe(
    Effect.provide([
      FetchHttpClient.layer,
      credentials({
        authToken: Redacted.make("token"),
        apiBaseUrl: `http://127.0.0.1:${address.port}`,
      }),
    ]),
    Effect.runPromise,
  );
};

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Key {
  readonly idempotency_key?: string;
}

describe.each([
  ["createSession", (key: Key) => createSession({ config: {}, events: [], ...key })],
  [
    "createTrigger",
    (key: Key) =>
      createTrigger({
        anthropicBeta: ["ccr-triggers-2026-01-30"],
        name: "a",
        session_request: {},
        ...key,
      }),
  ],
  [
    "createChannelRoutine",
    (key: Key) =>
      createChannelRoutine({
        channel_id: "a",
        name: "a",
        cron_expression: "0 0 * * *",
        prompt: "a",
        ...key,
      }),
  ],
] as const)("%s", (_, create) => {
  test("a retry after a 503 sends the generated key again", async () => {
    statuses.push(503);
    await run(create({}));
    expect(keys).toEqual([expect.stringMatching(uuidV4), keys[0]]);
  });

  test("two calls send different keys", async () => {
    await run(create({}));
    await run(create({}));
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("the caller's key is sent on every attempt", async () => {
    statuses.push(503);
    await run(create({ idempotency_key: "mine" }));
    expect(keys).toEqual(["mine", "mine"]);
  });
});
