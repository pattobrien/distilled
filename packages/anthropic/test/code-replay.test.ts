import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import { mockHttpClient, type MockResponse } from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";
import * as Retry from "../src/retry.ts";
import * as Unstable from "../src/unstable-services/index.ts";
import {
  endpointNamed,
  endpointOf,
  mismatch,
  operationIds,
  parametersOf,
  resolve,
  type Endpoint,
  type Operation,
} from "./code-spec.ts";

interface Recording {
  readonly method: string;
  readonly route: string;
  readonly query?: Record<string, string | ReadonlyArray<string>>;
  readonly body?: unknown;
  readonly status: number;
  readonly response: unknown;
}

const directory = new URL("./fixtures/code/", import.meta.url);
const files = readdirSync(directory, { recursive: true, encoding: "utf8" });
const read = (file: string) => readFileSync(new URL(file, directory), "utf8");
const calls = files
  .filter((file) => file.endsWith(".json"))
  .map((file) => ({ file, recording: JSON.parse(read(file)) as Recording }));
const streams = files
  .filter((file) => file.endsWith(".sse"))
  .map((file) => ({ file, operationId: basename(file).split(".")[0]!, events: read(file) }));

const pathNamesDroppedFromBody = new Set(["errors/pressChannelCardAction.400.json"]);

const methods = new Map<string, unknown>(
  Object.entries(Unstable)
    .filter(([module]) => module.startsWith("code"))
    .flatMap(([, module]) => Object.entries(module)),
);

const invoke = ({ operationId }: Operation, input: object) => {
  const method = methods.get(operationId);
  if (typeof method !== "function") throw new Error(`${operationId} is not generated`);
  return method(input);
};

const labelsOf = (operation: Operation) =>
  Object.fromEntries(
    parametersOf(operation)
      .filter((parameter) => parameter.in === "path")
      .map(({ name }) => [name, `a_${name}`]),
  );

const respondingWith = (response: MockResponse) => {
  const sent: Array<HttpClientRequest.HttpClientRequest> = [];
  const http = mockHttpClient((request) => {
    sent.push(request);
    return response;
  });
  const run = <A, E>(effect: Effect.Effect<A, E, AnthropicOpContext>) =>
    effect.pipe(
      Retry.none,
      Effect.provide([
        http,
        credentials({ authToken: Redacted.make("token") }),
        ResponseValidation.strict,
      ]),
      Effect.result,
      Effect.runPromise,
    );
  const request = async () => {
    expect(sent).toHaveLength(1);
    const web = await Effect.runPromise(HttpClientRequest.toWeb(sent[0]!));
    const { pathname, searchParams } = new URL(web.url);
    const text = await web.text();
    return {
      method: web.method,
      path: decodeURIComponent(pathname),
      query: [...searchParams].sort(),
      body: text === "" ? {} : JSON.parse(text),
    };
  };
  return { run, request };
};

const pathOf = ({ route }: Endpoint, input: Record<string, unknown>) =>
  route.replace(/\{(\w+)\}/g, (_, label: string) => String(input[label]));

const jsonSchemaOf = (content: Operation["requestBody"]) =>
  content?.content?.["application/json"]?.schema;

const framesOf = (events: string) =>
  events
    .split(/\r?\n\r?\n/)
    .map((block) => block.split(/\r?\n/))
    .filter((lines) => lines.some((line) => line.startsWith("data:")))
    .map((lines) => {
      const field = (name: string) =>
        lines
          .find((line) => line.startsWith(`${name}:`))
          ?.slice(name.length + 1)
          .trimStart();
      const id = field("id");
      return {
        event: field("event") ?? "message",
        data: JSON.parse(field("data") ?? ""),
        ...(id === undefined ? {} : { id }),
      };
    });

const armFor = (operation: Operation, event: string) => {
  const schema = operation.responses["200"]?.content?.["text/event-stream"]?.schema;
  if (schema === undefined) throw new Error(`${operation.operationId} does not stream`);
  const { oneOf = [schema] } = resolve(schema);
  if (!Array.isArray(oneOf)) throw new Error(`${operation.operationId}: oneOf is not a list`);
  return oneOf.find((arm) => Object(resolve(arm).properties).event?.enum?.includes(event));
};

test("every fixture is a recorded call or stream", () => {
  expect(files.filter((file) => !/(^|\/)[^.]+$|\.json$|\.sse$/.test(file))).toEqual([]);
});

test("every operation of specs/code.json is generated", () => {
  expect(operationIds.filter((id) => typeof methods.get(id) !== "function")).toEqual([]);
});

describe("recorded calls", () => {
  const replay = async ({ file, recording }: (typeof calls)[number]) => {
    const { method, route, query = {}, body, status, response } = recording;
    const endpoint = endpointOf(method, route);
    const { operation } = endpoint;
    expect(basename(file).split(".")[0]).toBe(operation.operationId);
    const { run, request } = respondingWith({ status, body: JSON.stringify(response) });
    const input = { ...labelsOf(operation), ...query, ...Object(body) };

    const result = await run(invoke(operation, input));

    expect(await request()).toEqual({
      method,
      path: pathOf(endpoint, input),
      query: Object.entries(query)
        .flatMap(([name, value]) => [value].flat().map((item) => [name, item]))
        .sort(),
      body: body ?? {},
    });
    if (status >= 400) {
      expect(result).toMatchObject({ _tag: "Failure", failure: { body: response } });
      expect(result).not.toMatchObject({ failure: { _tag: "AnthropicParseError" } });
      return;
    }
    expect(result).toMatchObject({ _tag: "Success", success: response });
    const sent = jsonSchemaOf(operation.requestBody);
    if (sent) expect(mismatch(sent, body)).toBeUndefined();
    const received = jsonSchemaOf(operation.responses[status]);
    if (received) expect(mismatch(received, response)).toBeUndefined();
  };

  test.each(calls.filter(({ file }) => !pathNamesDroppedFromBody.has(file)))("$file", replay);
  test.fails.each(calls.filter(({ file }) => pathNamesDroppedFromBody.has(file)))("$file", replay);
});

describe("recorded streams", () => {
  test.each(streams)("$file reaches the caller whole", async ({ operationId, events }) => {
    const { operation } = endpointNamed(operationId);
    const body = `${events}\n\nevent: not_in_the_spec\nid: 9\ndata: {"a":1}\n\n`;
    const { run } = respondingWith({ headers: { "content-type": "text/event-stream" }, body });
    const result = await run(Stream.runCollect(invoke(operation, labelsOf(operation))));
    expect(result).toMatchObject({ _tag: "Success", success: framesOf(body) });
  });

  test.each(streams)("$file matches the spec", ({ operationId, events }) => {
    const { operation } = endpointNamed(operationId);
    const problems = framesOf(events).flatMap((frame) => {
      const arm = armFor(operation, frame.event);
      const problem = arm ? mismatch(arm, frame) : "not in the spec";
      return problem === undefined ? [] : [`${frame.event}: ${problem}`];
    });
    expect([...new Set(problems)]).toEqual([]);
  });
});
