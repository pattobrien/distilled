import { inspect } from "node:util";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Redacted from "effect/Redacted";
import { describe, expect, test } from "vitest";
import * as AwsClient from "../src/client.ts";

const sessionToken = "fake-session-token";
const url = "https://bucket.s3.eu-west-1.amazonaws.com/key?list-type=2";

const brokenBody = () =>
  new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) }));

const bunFetchError = (path: string) => Object.assign(new TypeError("ECONNREFUSED"), { path });

const unreachable = HttpClient.make((request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ request, cause: bunFetchError(request.url) }),
    }),
  ),
);

const answering = (answer: () => Response) => {
  const sent: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      sent.push(request);
      return HttpClientResponse.fromWeb(request, answer());
    }),
  );
  return { client, sent };
};

test("a cause that quotes a URL with user info keeps only its code", async () => {
  const quoting = HttpClient.make((request) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({
          request,
          cause: Object.assign(new TypeError(`refused ${request.url}`), { code: "ERR_REFUSED" }),
        }),
      }),
    ),
  );
  const signed = AwsClient.sign({
    credentials: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: Redacted.make("secret") },
    service: "s3",
    region: "eu-west-1",
  });
  const error = await Effect.runPromise(
    quoting.pipe(signed).get("https://fake-user:fake-password@example.com/key").pipe(Effect.flip),
  );
  expect(error).toMatchObject({ reason: { cause: { code: "ERR_REFUSED" } } });
  expect(inspect(error, { customInspect: false, depth: Infinity })).not.toContain("fake-password");
});

describe.each([{ signQuery: false }, { signQuery: true }])("signQuery: $signQuery", (options) => {
  const signed = AwsClient.sign({
    ...options,
    credentials: {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: Redacted.make("secret"),
      sessionToken: Redacted.make(sessionToken),
    },
  });

  test.each([
    ["TransportError", unreachable.pipe(signed), "/<redacted>"],
    ["DecodeError", answering(brokenBody).client.pipe(signed), "/<redacted>"],
    [
      "StatusCodeError",
      answering(() => new Response(null, { status: 403 })).client.pipe(
        signed,
        HttpClient.filterStatusOk,
      ),
      "list-type=",
    ],
  ])("a %s does not hold the session token", async (tag, client, shownUrl) => {
    const error = await Effect.runPromise(
      client.get(url).pipe(
        Effect.flatMap((response) => response.text),
        Effect.flip,
      ),
    );
    if (!HttpClientError.isHttpClientError(error)) throw new Error("expected an HttpClientError");
    expect(error.reason._tag).toBe(tag);
    expect(error.request.url).toContain(shownUrl);
    expect(inspect(error, { customInspect: false, depth: Infinity })).not.toContain(sessionToken);
  });

  test("the sent request holds the session token, and the response reads as before", async () => {
    const { client, sent } = answering(() => new Response("hello", { status: 201 }));
    const response = await Effect.runPromise(client.pipe(signed).get(url));
    expect(response.status).toBe(201);
    expect(await Effect.runPromise(response.text)).toBe("hello");
    expect(inspect(sent[0], { customInspect: false, depth: Infinity })).toContain(sessionToken);
  });
});
