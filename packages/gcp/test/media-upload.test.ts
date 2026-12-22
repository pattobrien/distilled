import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { fromAccessToken } from "../src/credential-providers/from-access-token.ts";
import * as Endpoint from "../src/endpoint.ts";
import { CHUNK_SIZE } from "../src/media-upload.ts";
import * as Retry from "../src/retry.ts";
import { insertVideos } from "../src/services/youtube_v3.ts";

const ranges: string[] = [];

const server = http.createServer((request, response) => {
  request.resume().on("end", () => {
    const range = request.headers["content-range"];
    if (range === undefined) {
      response.setHeader("location", `http://${request.headers.host}/session`);
      return response.end();
    }
    ranges.push(range);
    const received = /^bytes (0-\d+)\/\*$/.exec(range)?.[1];
    if (received === undefined) return response.end(JSON.stringify({ id: "video" }));
    response.writeHead(308, { range: `bytes=${received}` });
    response.end();
  });
});

beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  ranges.length = 0;
});

const upload = (media: Stream.Stream<Uint8Array, Error>) =>
  Effect.suspend(() =>
    insertVideos({ part: ["snippet"], snippet: { title: "Launch" }, media }).pipe(
      Retry.none,
      Effect.provide(fromAccessToken({ accessToken: Redacted.make("test-token") })),
      Effect.provide(Endpoint.of(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

const sourceError = new Error("the source broke");

test.each([
  { name: "at once", sent: 0, expected: [] },
  { name: "in the first chunk", sent: 1024, expected: [] },
  {
    name: "after the first chunk",
    sent: 2 * CHUNK_SIZE + 1024,
    expected: [`bytes 0-${CHUNK_SIZE - 1}/*`],
  },
])("a stream that fails $name fails the upload and does not finish it", async (options) => {
  const media = Stream.concat(Stream.make(new Uint8Array(options.sent)), Stream.fail(sourceError));
  const error = await Effect.runPromise(Effect.flip(upload(media)));
  expect(HttpClientError.isHttpClientError(error) && error.reason.cause).toBe(sourceError);
  expect(ranges).toEqual(options.expected);
});

test("an empty stream uploads an empty file", async () => {
  expect(await Effect.runPromise(upload(Stream.empty))).toEqual({ id: "video" });
  expect(ranges).toEqual(["bytes */0"]);
});
