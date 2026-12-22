import { inspect } from "node:util";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Redacted from "effect/Redacted";
import { expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import * as Retry from "../src/retry.ts";
import { getMe } from "../src/services/telegram.ts";

test("a broken answer does not print the bot token", async () => {
  const broken = HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(
          new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) }),
        ),
      ),
    ),
  );
  const error = await Effect.runPromise(
    getMe({}).pipe(
      Retry.none,
      Effect.provide(credentials({ token: Redacted.make("1:fake-bot-token") })),
      Effect.provideService(HttpClient.HttpClient, broken),
      Effect.flip,
    ),
  );
  expect(inspect(error, { customInspect: false, showHidden: true, depth: Infinity })).not.toContain(
    "fake-bot-token",
  );
});
