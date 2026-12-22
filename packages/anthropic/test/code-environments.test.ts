import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import { mockHttpClient } from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { beforeEach, describe, expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";
import {
  getEnvironment,
  listEnvironments,
  updateEnvironment,
} from "../src/unstable-services/code_environments.ts";

const { response } = JSON.parse(
  readFileSync(new URL("./fixtures/code/getEnvironment.json", import.meta.url), "utf8"),
);
const variables = { FIRST: "first-value", SECOND: "second-value" };
const script = "echo script-value";
const environment = {
  ...response,
  config: { ...response.config, environment: variables, init_script: script },
};

const sent: Array<HttpClientRequest.HttpClientRequest> = [];
beforeEach(() => {
  sent.length = 0;
});

const run = <A, E>(
  effect: Effect.Effect<A, E, AnthropicOpContext>,
  bodies: ReadonlyArray<unknown>,
) =>
  effect.pipe(
    Effect.provide([
      mockHttpClient((request) => {
        sent.push(request);
        return { body: JSON.stringify(bodies[sent.length - 1]) };
      }),
      credentials({ authToken: Redacted.make("token") }),
    ]),
    Effect.runPromise,
  );
const webOf = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.runPromise(HttpClientRequest.toWeb(request));

const environment_id = "env_example_cloud";

describe("a decoded environment", () => {
  test.each([
    ["JSON.stringify", (value: unknown) => JSON.stringify(value)],
    ["inspect", (value: unknown) => inspect(value, { depth: null, showHidden: true })],
  ])("printed with %s shows no variable value and no setup script", async (_, print) => {
    const printed = print(await run(getEnvironment({ environment_id }), [environment]));
    expect(printed).toContain("FIRST");
    for (const secret of [...Object.values(variables), script]) {
      expect(printed).not.toContain(secret);
    }
  });

  test("goes back whole in an update", async () => {
    const update = Effect.gen(function* () {
      const { name, config } = yield* getEnvironment({ environment_id });
      if (config === null) return yield* Effect.fail("no config");
      return yield* updateEnvironment({ environment_id, name, config });
    });
    await run(update, [environment, environment]);
    const { config } = await (await webOf(sent[1]!)).json();
    expect(config).toMatchObject({ environment: variables, init_script: script });
  });
});

test("listEnvironments pages by the last id while there are more", async () => {
  const pages = [
    { environments: [{ environment_id: "1" }], has_more: true, first_id: "1", last_id: "1" },
    { environments: [{ environment_id: "2" }], has_more: false, first_id: "2", last_id: "2" },
  ];
  const items = await run(Stream.runCollect(listEnvironments.items({ limit: 1 })), pages);
  expect(items.map((item) => item.environment_id)).toEqual(["1", "2"]);
  const urls = await Promise.all(sent.map(async (request) => new URL((await webOf(request)).url)));
  expect(urls.map(({ searchParams }) => searchParams.get("after_id"))).toEqual([null, "1"]);
});
