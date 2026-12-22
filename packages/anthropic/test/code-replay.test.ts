import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import { defaultBudget } from "@distilled.cloud/core/retry";
import { mockHttpClient, type MockResponse } from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { beforeEach, describe, expect, expectTypeOf, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";
import * as Retry from "../src/retry.ts";
import {
  type CodeAiboTaskCard,
  createAiboRoom,
  createAiboTask,
  ensureAiboProject,
  listAiboFiles,
  listAiboTasks,
} from "../src/unstable-services/code_aibo.ts";
import {
  createChannel,
  getChannelThread,
  getChannelTimeline,
  listChannelArtifacts,
  listChannelAttachments,
  listChannelProjectFiles,
  listChannels,
  sendChannelMessage,
  setChannelOwnerDeviceDisabled,
  streamChannelMessages,
  writeChannelProjectFiles,
} from "../src/unstable-services/code_channels.ts";
import { createEnvironment } from "../src/unstable-services/code_environments.ts";
import { listMcpServers } from "../src/unstable-services/code_mcp_servers.ts";
import {
  createChannelMemory,
  listChannelMemories,
  updateChannelMemory,
} from "../src/unstable-services/code_memory.ts";
import {
  type CodeSessionControlResponsePayload,
  getSession,
  listSessionEvents,
  listSessions,
  sendSessionEvents,
  type SendSessionEventsRequestEventsItemPayload,
  streamSessionEvents,
  unarchiveSession,
} from "../src/unstable-services/code_sessions.ts";
import { listTriggers, runTrigger } from "../src/unstable-services/code_triggers.ts";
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

const Recording = Schema.Struct({
  method: Schema.String,
  route: Schema.String,
  query: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  ),
  headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  body: Schema.optionalKey(Schema.Unknown),
  status: Schema.Number,
  response: Schema.Unknown,
});
const readRecording = Schema.decodeUnknownSync(Schema.fromJsonString(Recording), {
  onExcessProperty: "error",
});

const directory = new URL("./fixtures/code/", import.meta.url);
const files = readdirSync(directory, { recursive: true, encoding: "utf8" });
const read = (file: string) => readFileSync(new URL(file, directory), "utf8");
const isObject = (file: string) => file.startsWith("objects/");
const objects = files
  .filter((file) => isObject(file) && file.endsWith(".json"))
  .map((file) => ({ file, schema: basename(file).split(".")[0]! }));
const calls = files
  .filter((file) => !isObject(file) && file.endsWith(".json"))
  .map((file) => ({ file, recording: readRecording(read(file)) }));
const streams = files
  .filter((file) => file.endsWith(".sse"))
  .map((file) => ({ file, operationId: basename(file).split(".")[0]!, events: read(file) }));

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

const lacksToolUseID = (file: string) => file.endsWith(".withoutToolUseID.json");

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
      headers: web.headers,
      body: text === "" ? {} : JSON.parse(text),
    };
  };
  return { run, request };
};

const inputNameOf = (header: string) =>
  header.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());

const pathOf = ({ route }: Endpoint, input: Record<string, unknown>) =>
  route.replace(/\{(\w+)\}/g, (_, label: string) => String(input[label]));

const jsonSchemaOf = (content: Operation["requestBody"]) =>
  content?.content?.["application/json"]?.schema;

const generatedKeyOf = (operation: Operation) => {
  const { properties } = resolve(jsonSchemaOf(operation.requestBody) ?? {});
  return "idempotency_key" in Object(properties) ? { idempotency_key: expect.any(String) } : {};
};

const reveal = (value: unknown): unknown => {
  if (Redacted.isRedacted(value)) return Redacted.value(value);
  if (Array.isArray(value)) return value.map(reveal);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, reveal(item)]));
};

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

test("every fixture is a recorded call, stream or object", () => {
  expect(files.filter((file) => !/(^|\/)[^.]+$|\.json$|\.sse$/.test(file))).toEqual([]);
});

test("every operation of specs/code.json is generated", () => {
  expect(operationIds.filter((id) => typeof methods.get(id) !== "function")).toEqual([]);
});

describe("recorded calls", () => {
  test.each(calls)("$file", async ({ file, recording }) => {
    const { method, route, query = {}, headers = {}, body, status, response } = recording;
    const endpoint = endpointOf(method, route);
    const { operation } = endpoint;
    expect(basename(file).split(".")[0]).toBe(operation.operationId);
    const { run, request } = respondingWith({ status, body: JSON.stringify(response) });
    const headerInput = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [inputNameOf(name), value.split(",")]),
    );
    const input = { ...labelsOf(operation), ...query, ...headerInput, ...Object(body) };

    const result = await run(invoke(operation, input));

    const { headers: sentHeaders, ...sentRequest } = await request();
    for (const [name, value] of Object.entries(headers)) expect(sentHeaders.get(name)).toBe(value);
    expect(sentRequest).toEqual({
      method,
      path: pathOf(endpoint, input),
      query: Object.entries(query)
        .flatMap(([name, value]) => [value].flat().map((item) => [name, item]))
        .sort(),
      body: { ...generatedKeyOf(operation), ...Object(body) },
    });
    const received = jsonSchemaOf(operation.responses[status] ?? operation.responses.default);
    if (received) expect(mismatch(received, response)).toBeUndefined();
    if (status >= 400) {
      expect(received).toBeDefined();
      expect(result).toMatchObject({ _tag: "Failure", failure: { body: response } });
      expect(result).not.toMatchObject({ failure: { _tag: "AnthropicParseError" } });
      return;
    }
    if (Result.isFailure(result)) throw result.failure;
    expect(reveal(result.success)).toMatchObject(Object(response));
    const sent = jsonSchemaOf(operation.requestBody);
    if (sent && !lacksToolUseID(file)) expect(mismatch(sent, body)).toBeUndefined();
  });
});

describe("a recorded answer without toolUseID", () => {
  test.each(calls.filter(({ file }) => lacksToolUseID(file)))(
    "$file can be read, not sent",
    ({ recording: { body } }) => {
      const { payload } = Object(body).events[0];
      const { response } = payload;
      const withToolUseID = {
        ...payload,
        response: { ...response, response: { ...response.response, toolUseID: "a" } },
      };
      const read = { $ref: "#/components/schemas/CodeSessionControlResponsePayload" };
      const sent = jsonSchemaOf(endpointNamed("sendSessionEvents").operation.requestBody)!;
      expect(mismatch(read, payload)).toBeUndefined();
      expect(mismatch(sent, { events: [{ payload }] })).toContain("toolUseID");
      expect(mismatch(sent, { events: [{ payload: withToolUseID }] })).toBeUndefined();
    },
  );
});

test.each(objects)("$file matches the spec", ({ file, schema }) => {
  const value: unknown = JSON.parse(read(file));
  expect(mismatch({ $ref: `#/components/schemas/${schema}` }, value)).toBeUndefined();
  const { body } = Object(value);
  if (schema !== "CodeMessage" || !body.startsWith("{")) return;
  const notice = { $ref: "#/components/schemas/CodeMessageNotice" };
  expect(mismatch(notice, JSON.parse(body))).toBeUndefined();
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

describe("an error event mid-stream reaches the caller", () => {
  const body = 'event: error\ndata: {"message":"gone"}\n\nevent: after\ndata: {}\n\n';
  const { run } = respondingWith({ headers: { "content-type": "text/event-stream" }, body });

  test("streamChannelMessages", async () => {
    const errors = streamChannelMessages({ channel_id: "a" }).pipe(
      Stream.filter((e) => e.event === "error"),
      Stream.runCollect,
    );
    expect(await run(errors)).toMatchObject({ success: [{ data: { message: "gone" } }] });
  });

  test("streamSessionEvents", async () => {
    const errors = streamSessionEvents({ session_id: "a" }).pipe(
      Stream.filter((e) => e.event === "error"),
      Stream.runCollect,
    );
    expect(await run(errors)).toMatchObject({ success: [{ data: { message: "gone" } }] });
  });
});

const cursorIn = async (request: HttpClientRequest.HttpClientRequest, name: string) => {
  const web = await Effect.runPromise(HttpClientRequest.toWeb(request));
  const text = await web.text();
  const inBody = text === "" ? undefined : JSON.parse(text)[name];
  return inBody ?? new URL(web.url).searchParams.get(name);
};

describe("paging follows the next cursor past short and empty pages", () => {
  const channel_id = "a";
  const next = { input: "cursor", output: "next_cursor", last: {} };
  const sameName = { input: "cursor", output: "cursor", last: { cursor: "" } };
  const page = { input: "page", output: "next_page", last: {} };
  test.each([
    ["listChannels", "data", next, listChannels.items({ scope: "joined" })],
    ["getChannelTimeline", "data", next, getChannelTimeline.items({ channel_id })],
    ["getChannelThread", "data", next, getChannelThread.items({ channel_id, thread_root_id: "a" })],
    ["listSessions", "data", next, listSessions.items({})],
    ["listSessionEvents", "data", next, listSessionEvents.items({ session_id: "a" })],
    ["listAiboTasks", "tasks", next, listAiboTasks.items({ channel_id })],
    ["listChannelArtifacts", "data", next, listChannelArtifacts.items({ channel_id })],
    [
      "listTriggers",
      "data",
      next,
      listTriggers.items({ anthropicBeta: ["ccr-triggers-2026-01-30"] }),
    ],
    ["listAiboFiles", "files", next, listAiboFiles.items({ channel_id })],
    ["listChannelProjectFiles", "entries", sameName, listChannelProjectFiles.items({ channel_id })],
    ["listChannelAttachments", "data", sameName, listChannelAttachments.items({ channel_id })],
    ["listChannelMemories", "data", page, listChannelMemories.items({ channel_id })],
  ] as const)("%s", async (_, list, { input, output, last }, items) => {
    const sent: Array<HttpClientRequest.HttpClientRequest> = [];
    const pages = [
      { [list]: [{ id: "1" }], [output]: "second" },
      { [list]: [], [output]: "third" },
      { [list]: [{ id: "2" }], ...last },
    ];
    const http = mockHttpClient((request) => {
      sent.push(request);
      return { body: JSON.stringify(pages[sent.length - 1]) };
    });
    const collected = await Effect.runPromise(
      Stream.runCollect<unknown, unknown, AnthropicOpContext>(items).pipe(
        Effect.provide([http, credentials({ authToken: Redacted.make("token") })]),
      ),
    );
    expect(collected).toEqual([{ id: "1" }, { id: "2" }]);
    const cursors = await Promise.all(sent.map((request) => cursorIn(request, input)));
    expect(cursors).toEqual([null, "second", "third"]);
  });
});

describe("listTriggers", () => {
  const anthropicBeta = ["ccr-triggers-2026-01-30"];
  const { response } = readRecording(read("getTrigger.json"));
  const data = [Object(response).trigger];

  test.each([{ data, has_more: true, next_cursor: "cursor_1" }, { data }])(
    "reads a page with %o",
    async (page) => {
      const { run, request } = respondingWith({ body: JSON.stringify(page) });
      const result = await run(listTriggers({ anthropicBeta, limit: 1 }));
      expect(result).toMatchObject({ _tag: "Success", success: page });
      expect(await request()).toMatchObject({
        method: "GET",
        path: "/v1/code/triggers",
        query: [["limit", "1"]],
      });
      const { operation } = endpointNamed("listTriggers");
      expect(mismatch(jsonSchemaOf(operation.responses["200"])!, page)).toBeUndefined();
    },
  );
});

describe("listAiboTasks types the question a task waits on", () => {
  const taskIn = async (file: string) => {
    const { response } = readRecording(read(file));
    const { run } = respondingWith({ body: JSON.stringify(response) });
    const { tasks } = Result.getOrThrow(await run(listAiboTasks({ channel_id: "a" })));
    return tasks[0]!;
  };

  test("while it is open", async () => {
    const { card, data } = await taskIn("listAiboTasks.waitingCard.json");
    expectTypeOf(card).toEqualTypeOf<CodeAiboTaskCard | undefined>();
    expect(card?.question).toBe("Red or blue?");
    expect(card?.options?.map(({ label }) => label)).toEqual(["Red", "Blue"]);
    expect(card?.state).toBe("pick_one");
    expect(data.waitAnsweredAt).toBeUndefined();
  });

  test("once it is answered", async () => {
    const { card, data } = await taskIn("listAiboTasks.waitAnswered.json");
    expect(card).toBeUndefined();
    expectTypeOf(data.waitAnsweredAt).toEqualTypeOf<string | undefined>();
    expect(data.waitAnsweredAt).toBe("2026-12-22T10:42:35.107Z");
  });
});

test("a question is answered with the suppressed_request_id of its pending action", async () => {
  const session_id = "a";
  const { response } = readRecording(read("getSession.askUserQuestion.json"));
  const session = respondingWith({ body: JSON.stringify(response) });
  const { response_shape } = Result.getOrThrow(await session.run(getSession({ session_id })));
  const {
    suppressed_request_id: request_id = "",
    tool_use_id: toolUseID,
    input,
  } = response_shape.external_metadata!.pending_actions![0]!;

  const answer = readRecording(read("sendSessionEvents.answerQuestion.withoutToolUseID.json"));
  const { run, request } = respondingWith({ body: JSON.stringify(answer.response) });
  const answers = { "Red or blue?": "Blue" };
  const { payload: recorded } = Object(answer.body).events[0];
  const { uuid } = recorded;
  const sent = sendSessionEvents({
    session_id,
    events: [
      {
        payload: {
          type: "control_response",
          uuid,
          response: {
            subtype: "success",
            request_id,
            response: { behavior: "allow", updatedInput: { ...input, answers }, toolUseID },
          },
        },
      },
    ],
  });
  expect(await run(sent)).toMatchObject({ _tag: "Success" });
  expect(toolUseID).not.toBe("");
  expect((await request()).body).toEqual({
    events: [
      {
        payload: {
          ...recorded,
          response: {
            ...recorded.response,
            response: { ...recorded.response.response, toolUseID },
          },
        },
      },
    ],
  });
});

describe("a failed call is repeated only when the server recognizes the repeat", () => {
  beforeEach(defaultBudget.reset);
  const anthropicBeta = ["ccr-triggers-2026-01-30"];
  const attemptsOf = async (effect: Effect.Effect<unknown, unknown, AnthropicOpContext>) => {
    const sent: Array<HttpClientRequest.HttpClientRequest> = [];
    const http = mockHttpClient((request) => {
      sent.push(request);
      return { status: 500, body: "{}" };
    });
    await effect.pipe(
      Effect.provide([http, credentials({ authToken: Redacted.make("token") })]),
      Effect.result,
      Effect.runPromise,
    );
    return Promise.all(
      sent.map(async (request) =>
        (await Effect.runPromise(HttpClientRequest.toWeb(request))).text(),
      ),
    );
  };

  test.each([
    ["createChannel", createChannel({ name: "a" })],
    ["createAiboRoom", createAiboRoom({ client_request_id: "a", name: "a" })],
    ["createAiboTask", createAiboTask({ channel_id: "a", title: "a" })],
    ["runTrigger", runTrigger({ anthropicBeta, trigger_id: "a" })],
    [
      "createEnvironment",
      createEnvironment({
        name: "a",
        kind: "anthropic_cloud",
        config: {
          environment_type: "anthropic",
          cwd: "/home/user",
          environment: {},
          languages: [],
        },
      }),
    ],
    [
      "writeChannelProjectFiles",
      writeChannelProjectFiles({
        channel_id: "a",
        files: [{ path: "a", content: "YQ==", keep_both: true }],
      }),
    ],
    [
      "createChannelMemory",
      createChannelMemory({
        channel_id: "a",
        path: "/a",
        content: "a",
        precondition: { type: "not_exists" },
      }),
    ],
    ["unarchiveSession", unarchiveSession({ session_id: "a" })],
    ["ensureAiboProject", ensureAiboProject({})],
  ] as const)("%s is sent once", async (_, effect) => {
    expect(await attemptsOf(effect)).toHaveLength(1);
  });

  test.each([
    [
      "sendChannelMessage",
      sendChannelMessage({ channel_id: "a", client_message_id: "id", body: "a" }),
    ],
    [
      "sendSessionEvents",
      sendSessionEvents({
        session_id: "a",
        events: [
          { payload: { type: "user", uuid: "id", message: { role: "user", content: "a" } } },
        ],
      }),
    ],
    [
      "updateChannelMemory",
      updateChannelMemory({
        channel_id: "a",
        memory_id: "a",
        content: "a",
        precondition: { type: "content_sha256", content_sha256: "a" },
      }),
    ],
  ] as const)("%s is repeated unchanged", async (_, effect) => {
    const bodies = await attemptsOf(effect);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
  });
});

test("the types refuse calls that the server refuses", () => {
  const channel_id = "a";
  const calls = [
    setChannelOwnerDeviceDisabled({ channel_id, disabled: true }),
    // @ts-expect-error
    setChannelOwnerDeviceDisabled({ channel_id, disabled: false }),
    // @ts-expect-error
    setChannelOwnerDeviceDisabled({ channel_id }),
    // @ts-expect-error
    runTrigger({ trigger_id: "a" }),
    // @ts-expect-error
    listMcpServers({}),
  ];
  expect(calls).toHaveLength(5);
});

test("the types refuse to send an incomplete answer, and read a stored one", () => {
  const type = "control_response";
  const envelope = { subtype: "success", request_id: "a" } as const;
  const allow = { behavior: "allow", updatedInput: {} } as const;
  const deny = { behavior: "deny", message: "a" } as const;
  const toolUseID = "a";
  const sent: Array<SendSessionEventsRequestEventsItemPayload> = [
    { type, uuid: "a", response: { ...envelope, response: { ...allow, toolUseID } } },
    { type, uuid: "a", response: { ...envelope, response: { ...deny, toolUseID } } },
    { type, uuid: "a", response: { ...envelope, response: { action: "accept", content: {} } } },
    { type, uuid: "a", response: { ...envelope, response: { action: "decline" } } },
    // @ts-expect-error
    { type, uuid: "a", response: { ...envelope, response: allow } },
    // @ts-expect-error
    { type, uuid: "a", response: { ...envelope, response: deny } },
    // @ts-expect-error
    { type, uuid: "a", response: { ...envelope, response: { action: "cancel" } } },
    // @ts-expect-error
    { type, uuid: "a", response: envelope },
  ];
  const stored: Array<CodeSessionControlResponsePayload> = [
    { type, uuid: "a", response: { ...envelope, response: allow } },
    { type, uuid: "a", response: { ...envelope, response: deny } },
  ];
  expect([...sent, ...stored]).toHaveLength(10);
});
