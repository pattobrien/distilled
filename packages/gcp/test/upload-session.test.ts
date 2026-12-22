import { inspect } from "node:util";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, test } from "vitest";
import { fromAccessToken } from "../src/credential-providers/from-access-token.ts";
import type { GcpOpContext } from "../src/protocol.ts";
import * as ResumableUpload from "../src/resumable-upload.ts";
import * as Retry from "../src/retry.ts";
import { insertVideos } from "../src/services/youtube_v3.ts";

const uploadId = "fake-upload-id";
const uri = `https://www.googleapis.com/upload/youtube/v3/videos?upload_id=${uploadId}`;

const google = (put: HttpClient.HttpClient) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      request.method === "PUT"
        ? put.execute(request)
        : Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { headers: { location: uri } })),
          ),
    ),
  );

const unreachable = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request,
        cause: Object.assign(new TypeError("ECONNREFUSED"), { path: request.url }),
      }),
    }),
  ),
);

const brokenBody = HttpClient.make((request) =>
  Effect.sync(() =>
    HttpClientResponse.fromWeb(
      request,
      new Response(
        new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) }),
      ),
    ),
  ),
);

class UnreadableBlob extends Blob {
  override slice(): Blob {
    return Object.assign(new Blob(), { arrayBuffer: () => Promise.reject(new Error("gone")) });
  }
}

const upload = (media: Blob) =>
  insertVideos({ part: ["snippet"], snippet: { title: "Launch" }, media });

const sendChunk = ResumableUpload.send(
  insertVideos,
  { uri },
  { offset: 0, bytes: new Uint8Array(3), size: 3 },
);

type Failure = readonly [
  name: string,
  tag: string,
  call: Effect.Effect<unknown, unknown, GcpOpContext>,
  put: HttpClient.HttpClient,
];

test.each<Failure>([
  ["a chunk that is not answered", "TransportError", sendChunk, unreachable],
  ["a chunk whose answer breaks off", "DecodeError", sendChunk, brokenBody],
  ["an upload whose answer breaks off", "DecodeError", upload(new Blob(["abc"])), brokenBody],
  ["a file that can't be read", "EncodeError", upload(new UnreadableBlob(["abc"])), brokenBody],
])("%s fails without the session's upload_id", async (_, tag, call, put) => {
  const error = await Effect.runPromise(
    Effect.flip(call).pipe(
      Retry.none,
      Effect.provide(fromAccessToken({ accessToken: Redacted.make("fake-token") })),
      Effect.provide(google(put)),
    ),
  );
  if (!HttpClientError.isHttpClientError(error)) throw new Error("expected an HttpClientError");
  expect(error.reason._tag).toBe(tag);
  expect(error.message).not.toContain(uploadId);
  expect(inspect(error, { customInspect: false, depth: Infinity })).not.toContain(uploadId);
});
