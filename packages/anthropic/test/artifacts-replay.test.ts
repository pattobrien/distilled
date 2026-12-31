import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import { mockHttpClient } from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { describe, expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";
import * as Retry from "../src/retry.ts";
import * as Artifacts from "../src/unstable-services/artifacts_mcp.ts";
import { mismatchIn, type Spec } from "./code-spec.ts";

const Recording = Schema.Struct({
  method: Schema.String,
  route: Schema.String,
  body: Schema.Unknown,
  status: Schema.Number,
  response: Schema.Unknown,
});
const readRecording = Schema.decodeUnknownSync(Schema.fromJsonString(Recording), {
  onExcessProperty: "error",
});

const spec: Spec = JSON.parse(
  readFileSync(new URL("./fixtures/artifacts-spec.json", import.meta.url), "utf8"),
);
const operationIds = Object.values(spec.paths)
  .flatMap((methods) => Object.values(methods))
  .map(({ operationId }) => operationId);

const directory = new URL("./fixtures/artifacts/", import.meta.url);
const recordings = readdirSync(directory, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".json"))
  .map((file) => ({
    file,
    operationId: basename(file).split(".")[0]!,
    recording: readRecording(readFileSync(new URL(file, directory), "utf8")),
  }));
const failures = recordings.filter(({ file }) => file.startsWith("errors/"));
const answers = recordings.filter(({ file }) => !file.startsWith("errors/"));

const methods = new Map<string, unknown>(Object.entries(Artifacts));
const uploadToken = "example-upload-token";

const replay = async ({ operationId, recording }: (typeof recordings)[number]) => {
  const { method: verb, route, body, status, response } = recording;
  expect(spec.paths[route]?.[verb.toLowerCase()]?.operationId).toBe(operationId);
  const sent: Array<HttpClientRequest.HttpClientRequest> = [];
  const http = mockHttpClient((request) => {
    sent.push(request);
    return { status, body: JSON.stringify(response) };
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
  const method = methods.get(operationId);
  if (typeof method !== "function") throw new Error(`${operationId} is not generated`);
  const input =
    typeof body === "string"
      ? {
          upload_id: "U1",
          xUploadToken: Redacted.make(uploadToken),
          body: new TextEncoder().encode(body),
        }
      : body;
  const result = await run(method(input));
  expect(sent).toHaveLength(1);
  return { result, request: await Effect.runPromise(HttpClientRequest.toWeb(sent[0]!)) };
};

const reveal = (value: unknown): unknown => {
  if (Redacted.isRedacted(value)) return Redacted.value(value);
  if (Array.isArray(value)) return value.map(reveal);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, reveal(item)]));
};

const answerOf = (response: unknown) => {
  const { result } = Object(response);
  if (result === undefined) return response;
  if (result.structuredContent !== undefined) return result.structuredContent;
  const summary = result.content.find(({ text }: { text?: string }) => text?.startsWith("{"));
  const contents = result.content.flatMap((block: { resource?: unknown }) => block.resource ?? []);
  return { ...JSON.parse(summary.text), ...(contents.length === 0 ? {} : { contents }) };
};

const named = (answer: unknown): unknown =>
  JSON.parse(JSON.stringify(answer).replaceAll('"X-Upload-Token"', '"X_Upload_Token"'));

test("every operation of artifacts-spec.json has a recorded answer", () => {
  const recorded = new Set(answers.map(({ operationId }) => operationId));
  expect(operationIds.filter((id) => !recorded.has(id))).toEqual([]);
});

describe("recorded calls", () => {
  test.each(recordings)("$file is sent as it was recorded", async (recorded) => {
    const { method, route, body } = recorded.recording;
    const { request } = await replay(recorded);
    const { pathname } = new URL(request.url);
    expect(request.method).toBe(method);
    expect(request.headers.get("authorization")).toBe("Bearer token");
    if (method === "PUT") {
      expect(pathname).toBe("/api/artifacts/mcp/upload/U1");
      expect(request.headers.get("x-upload-token")).toBe(uploadToken);
      expect(await request.text()).toBe(body);
      return;
    }
    expect(pathname).toBe("/api/artifacts/mcp");
    expect(await request.json()).toMatchObject({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: basename(route), arguments: body },
    });
  });

  test.each(answers)("$file reaches the caller whole and matches the spec", async (recorded) => {
    const { route, method, response } = recorded.recording;
    const { result } = await replay(recorded);
    if (result._tag === "Failure") throw result.failure;
    const answer = answerOf(response);
    expect(reveal(result.success)).toEqual(named(answer));
    const { content } = spec.paths[route]![method.toLowerCase()]!.responses["200"]!;
    const { schema } = content!["application/json"]!;
    expect(mismatchIn(spec.components.schemas, schema, answer)).toBeUndefined();
  });
});

const tags: Record<string, readonly [tag: string, message: string]> = {
  "createArtifactFromType.404": ["NotFound", "not found"],
  "listArtifactFiles.400": ["BadRequest", "invalid slug"],
  "listArtifactFiles.401": ["Unauthorized", "Invalid bearer token"],
  "listArtifactFiles.404": ["NotFound", "not found"],
  "publishArtifactUploads.409": ["Conflict", "From this server"],
  "publishArtifactUploads.422": ["UnprocessableEntity", "is not staged"],
  "publishArtifactUploads.422.ofType": ["UnprocessableEntity", "belongs to the artifact's type"],
  "readArtifactFiles.400.ofType": ["BadRequest", "came with the artifact's type"],
  "uploadArtifactFile.400": ["BadRequest", "hash_mismatch"],
  "uploadArtifactFile.403": ["Forbidden", "bad_token"],
  "uploadArtifactFile.409": ["UploadAlreadyUsed", "already_used"],
  "uploadArtifactFile.413": ["UnknownAnthropicError", "size_mismatch"],
};

describe("recorded errors", () => {
  test("each one has an expected class", () => {
    expect(failures.map(({ file }) => basename(file, ".json")).sort()).toEqual(
      Object.keys(tags).sort(),
    );
  });

  test.each(failures)("$file", async (recorded) => {
    const [tag, message] = tags[basename(recorded.file, ".json")]!;
    const { result } = await replay(recorded);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: tag, message: expect.stringContaining(message) },
    });
  });
});
