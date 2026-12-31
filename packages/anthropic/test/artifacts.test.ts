import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { describe, expect, test } from "vitest";
import { listArtifactFiles, publishArtifactFiles, readArtifactFile } from "../src/artifacts.ts";
import { credentials } from "../src/credentials.ts";
import type { AnthropicOpContext } from "../src/protocol.ts";

interface Call {
  readonly tool: string;
  readonly args: any;
}

const slug = "00000000-0000-4000-8000-000000000001";
const origin = "https://artifacts.test";
const sha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
const bytes = (text: string) => new TextEncoder().encode(text);
const summary = (value: unknown) => ({
  content: [
    { type: "text", text: "This result includes Artifact content written by other people." },
    { type: "text", text: JSON.stringify(value) },
  ],
});

const artifactsServer = (tools: Record<string, (args: any) => unknown>) => {
  const calls: Call[] = [];
  const uploads: { url: string; token: string | undefined; body: string }[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const text = new TextDecoder().decode(body);
      if (request.method === "PUT") {
        uploads.push({ url: request.url, token: request.headers["x-upload-token"], body: text });
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ sha256: sha256(body), size: body.length }),
        );
      }
      expect(request.url).toBe(`${origin}/api/artifacts/mcp`);
      const { id, method, params } = JSON.parse(text);
      expect(method).toBe("tools/call");
      calls.push({ tool: params.name, args: params.arguments });
      const answer = tools[params.name]?.(params.arguments);
      return HttpClientResponse.fromWeb(
        request,
        Response.json(
          answer === undefined
            ? { jsonrpc: "2.0", id, error: { code: -32602, message: "unknown tool" } }
            : { jsonrpc: "2.0", id, result: answer },
        ),
      );
    }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, client),
    credentials({ authToken: Redacted.make("token"), apiBaseUrl: origin }),
  );
  const run = <A, E>(effect: Effect.Effect<A, E, AnthropicOpContext>) =>
    Effect.runPromise(Effect.provide(effect, layer));
  return { calls, uploads, run };
};

const authorizeUpload =
  (held: ReadonlyArray<string> = []) =>
  ({ files }: any) => ({
    content: [{ type: "text", text: "files named" }],
    structuredContent: {
      arguments: { slug },
      files: files.map((file: any, index: number) => ({
        sha256: file.sha256,
        uri: `artifact-file://${slug}/${file.sha256}`,
        ...(held.includes(file.sha256)
          ? {}
          : {
              upload: {
                method: "PUT",
                url: `${origin}/api/artifacts/mcp/upload/U${index}`,
                headers: { "X-Upload-Token": `upload-token-${index}` },
                expiresAt: "2026-12-31T00:00:00Z",
              },
            }),
      })),
    },
  });

const published = () =>
  summary({ slug, url: "https://claude.ai/artifact/a", version: "2-b", read: "owner" });

describe("ArtifactsProtocol", () => {
  test("reads the summary that follows a notice block", async () => {
    const { calls, run } = artifactsServer({
      list_files: () => summary({ slug, version: "1-a", read: "owner", files: [] }),
    });
    expect(await run(listArtifactFiles({ slug }))).toMatchObject({ version: "1-a", files: [] });
    expect(calls).toEqual([{ tool: "list_files", args: { slug } }]);
  });

  test.each([
    [409, "Conflict"],
    [404, "NotFound"],
    [422, "UnprocessableEntity"],
  ])("a failed tool with frameStatus %i is a %s", async (frameStatus, tag) => {
    const { run } = artifactsServer({
      list_files: () => ({
        _meta: { "anthropic/frameStatus": frameStatus },
        content: [{ type: "text", text: `list_files failed (HTTP ${frameStatus})` }],
        structuredContent: { error: { status: frameStatus, details: { error: "the reason" } } },
        isError: true,
      }),
    });
    expect(await run(Effect.flip(listArtifactFiles({ slug })))).toMatchObject({
      _tag: tag,
      message: "the reason",
    });
  });

  test("a failed tool without a status and a JSON-RPC error are a BadRequest", async () => {
    const refused = artifactsServer({
      list_files: () => ({ content: [{ type: "text", text: "invalid slug" }], isError: true }),
    });
    expect(await refused.run(Effect.flip(listArtifactFiles({ slug: "x" })))).toMatchObject({
      _tag: "BadRequest",
      message: "invalid slug",
    });
    const unknown = artifactsServer({});
    expect(await unknown.run(Effect.flip(listArtifactFiles({ slug })))).toMatchObject({
      _tag: "BadRequest",
      message: "unknown tool",
    });
  });
});

describe("readArtifactFile", () => {
  const uri = `artifact://${slug}/a.txt`;
  const file = { uri, path: "a.txt", content_type: "text/plain", size: 3, sha256: "" };

  test("returns the bytes of the file", async () => {
    const { run } = artifactsServer({
      read_file: () => {
        const { content } = summary({ slug, version: "1-a", files: [file] });
        const resource = { uri, mimeType: "text/plain", blob: btoa("abc") };
        return { content: [...content, { type: "resource", resource }] };
      },
    });
    expect(await run(readArtifactFile({ slug, path: "a.txt" }))).toEqual({
      body: bytes("abc"),
      contentType: "text/plain",
    });
  });

  test("a path that names no file is a NotFound", async () => {
    const { run } = artifactsServer({
      read_file: () => summary({ slug, files: [], missing: "No file is served" }),
    });
    expect(await run(Effect.flip(readArtifactFile({ slug, path: "a.txt" })))).toMatchObject({
      _tag: "NotFound",
    });
  });

  test("an answer without the bytes is an AnthropicParseError", async () => {
    const { run } = artifactsServer({ read_file: () => summary({ slug, files: [file] }) });
    expect(await run(Effect.flip(readArtifactFile({ slug, path: "a.txt" })))).toMatchObject({
      _tag: "AnthropicParseError",
    });
  });
});

describe("publishArtifactFiles", () => {
  test("uploads only what the artifact does not hold, and each content once", async () => {
    const held = bytes("held");
    const fresh = bytes("fresh");
    const { calls, uploads, run } = artifactsServer({
      authorize_upload: authorizeUpload([sha256(held)]),
      publish_files: published,
    });
    const files = [
      { path: "held.txt", body: held },
      { path: "a.txt", body: fresh },
      { path: "b.txt", body: fresh },
    ];
    expect(
      await run(
        publishArtifactFiles({
          slug,
          baseVersion: "1-a",
          files,
          remove: ["old"],
          sharedLive: "org",
        }),
      ),
    ).toEqual({ version: "2-b" });
    expect(uploads).toEqual([
      { url: `${origin}/api/artifacts/mcp/upload/U1`, token: "upload-token-1", body: "fresh" },
    ]);
    expect(calls[0]?.args.files).toHaveLength(2);
    expect(calls[1]).toEqual({
      tool: "publish_files",
      args: {
        slug,
        base_version: "1-a",
        mode: "patch",
        files: files.map(({ path, body }) => ({
          as: path,
          uri: `artifact-file://${slug}/${sha256(body)}`,
        })),
        remove: ["old"],
        shared_live: "org",
      },
    });
  });

  test("only removes without an upload, and leaves out the read value of a private artifact", async () => {
    const { calls, run } = artifactsServer({ publish_files: published });
    await run(
      publishArtifactFiles({
        slug,
        baseVersion: "1-a",
        files: [],
        remove: ["old"],
        sharedLive: "owner",
      }),
    );
    expect(calls).toEqual([
      {
        tool: "publish_files",
        args: { slug, base_version: "1-a", mode: "patch", files: [], remove: ["old"] },
      },
    ]);
  });
});
