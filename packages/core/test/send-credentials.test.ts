import { spawn } from "node:child_process";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import * as Send from "../src/send.ts";

const token = "fake-token-123";
const organization = "fake-organization-456";

let server: http.Server;
let origin = "";
let refusedOrigin = "";
let received: http.IncomingHttpHeaders = {};

const listen = async (listening: http.Server) => {
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
};

const close = (listening: http.Server) =>
  new Promise<void>((resolve) => {
    listening.closeAllConnections();
    listening.close(() => resolve());
  });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    received = req.headers;
    if (req.url === "/ok") {
      res.end("ok");
      return;
    }
    res.writeHead(200, { "content-length": "500" });
    res.write("partial");
    setTimeout(() => req.socket.destroy(), 20);
  });
  origin = await listen(server);
  const unused = http.createServer();
  refusedOrigin = await listen(unused);
  await close(unused);
});

afterAll(() => close(server));

const request = (url: string, bearer = token) =>
  HttpClientRequest.get(url).pipe(
    HttpClientRequest.setHeaders({
      authorization: `Bearer ${bearer}`,
      "x-api-key": bearer,
      "x-organization-uuid": organization,
    }),
  );

const run = <A, E>(
  layer: Layer.Layer<HttpClient.HttpClient>,
  sent: HttpClientRequest.HttpClientRequest,
  read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, E>,
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const context = (yield* Effect.context<never>()) as Context.Context<any>;
      return yield* read(yield* Send.send(context, client, sent));
    }).pipe(Effect.provide(layer)),
  );

const expectNoCredentials = (printed: string) => {
  expect(printed).not.toContain(token);
  expect(printed).not.toContain(organization);
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error("the request succeeded");
  const error = Cause.squash(exit.cause);
  expectNoCredentials(inspect(error, { depth: Infinity, customInspect: false }));
  expectNoCredentials(inspect(error, { depth: Infinity }));
  expectNoCredentials(Cause.pretty(exit.cause));
  return error;
};

const clients: ReadonlyArray<readonly [string, Layer.Layer<HttpClient.HttpClient>]> = [
  ["fetch", FetchHttpClient.layer],
  ["node http", NodeHttpClient.layerNodeHttp],
  ["undici", NodeHttpClient.layerUndici],
];

describe.each(clients)("%s client", (_, layer) => {
  test("a successful request sends the real credentials", async () => {
    const exit = await run(layer, request(`${origin}/ok`), (response) => response.text);
    expect(exit).toEqual(Exit.succeed("ok"));
    expect(received).toMatchObject({
      authorization: `Bearer ${token}`,
      "x-api-key": token,
      "x-organization-uuid": organization,
    });
  });

  test("a refused connection fails without the credentials", async () => {
    const exit = await run(layer, request(refusedOrigin), (response) => response.text);
    expect(failureOf(exit)).toMatchObject({ reason: { _tag: "TransportError" } });
  });

  test.each([
    ["stream", (response) => Stream.runDrain(response.stream)],
    ["text", (response) => response.text],
    ["arrayBuffer", (response) => response.arrayBuffer],
    ["json", (response) => response.json],
  ] satisfies ReadonlyArray<
    readonly [
      string,
      (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<unknown, unknown>,
    ]
  >)("a dropped body read as %s fails without the credentials", async (_name, read) => {
    const exit = await run(layer, request(`${origin}/dropped`), read);
    expect(failureOf(exit)).toMatchObject({ reason: { _tag: "DecodeError" } });
  });

  test("a token with a line break fails without the token", async () => {
    const exit = await run(layer, request(`${origin}/ok`, `${token}\nx`), (r) => r.text);
    expect(failureOf(exit)).toMatchObject({ reason: { _tag: "EncodeError" } });
  });
});

test("fetch still sends a token that ends with a line break", async () => {
  const sent = request(`${origin}/ok`, `${token}\n`);
  const exit = await run(FetchHttpClient.layer, sent, (response) => response.text);
  expect(exit).toEqual(Exit.succeed("ok"));
  expect(received.authorization).toBe(`Bearer ${token}`);
});

test.each([
  ["a refused connection", () => refusedOrigin],
  ["a dropped body", () => `${origin}/dropped`],
])("Node prints %s left unhandled without the credentials", async (_, target) => {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("./fixtures/unhandled-send.ts", import.meta.url))],
    {
      env: {
        ...process.env,
        TARGET_URL: target(),
        FAKE_TOKEN: token,
        FAKE_ORGANIZATION: organization,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let printed = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
  const code = await new Promise((resolve) => child.on("close", resolve));
  expect(code).toBe(1);
  expect(printed).toContain("HttpClientError");
  expect(printed).toContain("<redacted>");
  expectNoCredentials(printed);
});
