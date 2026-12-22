/** Mock-transport regressions for the Linear Query SDK, using captured Linear error envelopes. */

import { inspect } from "node:util";
import {
  GqlTransport,
  GraphQLFailure,
  GraphQLTransportError,
  UnknownGraphQLError,
  type CompiledOperation,
  type GraphQLResponse,
  type RawGraphQLError,
} from "@distilled.cloud/core/graphql";
import { Query } from "@distilled.cloud/core/query";
import {
  CredentialsFromClientCredentials,
  CredentialsFromToken,
  GraphQLLive,
  Linear,
  type TokenKind,
} from "@distilled.cloud/linear";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import { describe, expect, test } from "vitest";

/** Answers each request with the next response; the last one repeats. */
const sequence = (...responses: GraphQLResponse[]) => {
  const requests: CompiledOperation[] = [];
  const layer = Layer.succeed(GqlTransport, {
    execute: (request) =>
      Effect.sync(() => {
        requests.push(request);
        return responses[Math.min(requests.length, responses.length) - 1]!;
      }),
  });
  return { layer, requests };
};

const run = <A, E>(effect: Effect.Effect<A, E, GqlTransport>, layer: Layer.Layer<GqlTransport>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layer)));

const failure = async <A, E>(
  effect: Effect.Effect<A, E, GqlTransport>,
  layer: Layer.Layer<GqlTransport>,
): Promise<E> => {
  const result = await Effect.runPromise(Effect.result(effect.pipe(Effect.provide(layer))));
  if (Result.isSuccess(result)) throw new Error("expected a failure");
  return result.failure;
};

const notFound = (root: string, entity: string): RawGraphQLError => ({
  message: `Entity not found: ${entity}`,
  path: [root],
  extensions: {
    type: "invalid input",
    code: "INPUT_ERROR",
    statusCode: 400,
    userError: true,
    userPresentableMessage: `Could not find referenced ${entity}.`,
  },
});

const unreachable = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ request }),
      }),
    ),
  ),
);

const answering = (status: number) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status }))),
    ),
  );

const getTeam = Query.fn((id: string) => {
  const team = Linear.team({ id });
  return { id: team.id, key: team.key };
});

const deleteLabel = Query.fn((id: string) =>
  Linear.issueLabelDelete({ id }).pipe(Query.map((payload) => payload.success)),
);

describe("Linear Query SDK", () => {
  test("teams({ filter, first }) is one POST with typed variables", async () => {
    const { layer, requests } = sequence({
      data: {
        teams: { edges: [{ node: { id: "t1", key: "ENG", name: "Eng" } }] },
      },
    });
    const result = await run(
      Query.fn(() =>
        Linear.teams({ filter: { key: { eq: "ENG" } }, first: 1 }).pipe(
          Query.map((team) => ({ id: team.id, key: team.key })),
        ),
      )(),
      layer,
    );
    expect(result).toEqual([{ id: "t1", key: "ENG" }]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.document).toContain("TeamFilter");
    expect(requests[0]!.document).toContain("edges");
    expect(requests[0]!.document).not.toContain("name");
  });

  test("issueLabelCreate selects through the payload to the label", async () => {
    const { layer, requests } = sequence({
      data: {
        issueLabelCreate: {
          success: true,
          issueLabel: { id: "l1", parent: { id: "g1" } },
        },
      },
    });
    const result = await run(
      Query.fn(() => {
        const payload = Linear.issueLabelCreate({
          input: { name: "bug", teamId: "t1", parentId: "g1" },
        });
        return {
          success: payload.success,
          id: payload.issueLabel.id,
          parentId: payload.issueLabel.parent.pipe(Query.map((parent) => parent?.id)),
        };
      })(),
      layer,
    );
    expect(result).toEqual({ success: true, id: "l1", parentId: "g1" });
    expect(requests[0]!.kind).toBe("mutation");
    expect(requests[0]!.document).toContain("IssueLabelCreateInput!");
    expect(Object.values(requests[0]!.variables)).toEqual([
      { name: "bug", teamId: "t1", parentId: "g1" },
    ]);
  });

  test("an unobserved code is UnknownGraphQLError with the root", async () => {
    const error = await failure(
      getTeam("t1"),
      sequence({
        data: null,
        errors: [
          {
            message: "Forbidden",
            path: ["team"],
            extensions: { code: "FORBIDDEN", type: "forbidden" },
          },
        ],
      }).layer,
    );
    expect(error).toBeInstanceOf(UnknownGraphQLError);
    expect(error).toMatchObject({ code: "FORBIDDEN", coordinate: "team" });
  });

  test("errors with different tags fail together", async () => {
    const error = await failure(
      Query.fn(() => ({
        a: Linear.team({ id: "a" }).id,
        b: Linear.team({ id: "b" }).id,
      }))(),
      sequence({
        data: { team: null, team_0: null },
        errors: [
          notFound("team", "Team"),
          {
            message: "Argument Validation Error",
            path: ["team_0"],
            extensions: { code: "INVALID_INPUT", type: "invalid input" },
          },
        ],
      }).layer,
    );
    expect(error).toBeInstanceOf(GraphQLFailure);
    expect((error as GraphQLFailure).errors.map((issue) => issue._tag)).toEqual([
      "LinearNotFound",
      "LinearInvalidInput",
    ]);
  });

  test("Query.items follows endCursor until hasNextPage is false", async () => {
    const page = (
      nodes: ReadonlyArray<object>,
      hasNextPage: boolean,
      endCursor: string | null,
    ) => ({
      edges: nodes.map((node) => ({ node })),
      pageInfo: { hasNextPage, endCursor },
    });
    const { layer, requests } = sequence(
      {
        data: { issueLabels: page([{ name: "a" }, { name: "b" }], true, "c1") },
      },
      { data: { issueLabels: page([{ name: "c" }], false, null) } },
    );
    const names = await run(
      Stream.runCollect(
        Query.items(Linear.issueLabels({ first: 2 }).pipe(Query.map((label) => label.name))),
      ),
      layer,
    );
    expect([...names]).toEqual(["a", "b", "c"]);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.document).toContain("hasNextPage");
    expect(Object.values(requests[1]!.variables)).toContain("c1");
  });

  test("rate limits retry queries but not mutations", async () => {
    const limited: GraphQLResponse = {
      data: null,
      status: 400,
      errors: [
        {
          message: "Rate limit exceeded",
          extensions: { code: "RATELIMITED", type: "ratelimited" },
        },
      ],
    };
    const query = sequence(limited, {
      data: { team: { id: "t1", key: "ENG" } },
    });
    expect(await run(getTeam("t1"), query.layer)).toEqual({
      id: "t1",
      key: "ENG",
    });
    expect(query.requests).toHaveLength(2);

    const mutation = sequence(limited, {
      data: { issueLabelDelete: { success: true } },
    });
    const error = await failure(deleteLabel("l1"), mutation.layer);
    expect(error._tag).toBe("LinearRateLimited");
    expect(mutation.requests).toHaveLength(1);
  });

  test("GraphQLLive sends API keys bare and OAuth tokens as Bearer", async () => {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          seen.push({
            url: request.url,
            authorization: request.headers["authorization"],
          });
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({
                errors: [
                  {
                    message: "Authentication required, not authenticated",
                    extensions: {
                      code: "AUTHENTICATION_ERROR",
                      type: "authentication error",
                    },
                  },
                ],
              }),
              { status: 401 },
            ),
          );
        }),
      ),
    );
    const live = (tokenKind: TokenKind) =>
      GraphQLLive.pipe(
        Layer.provideMerge(http),
        Layer.provideMerge(CredentialsFromToken({ token: Redacted.make("k"), tokenKind })),
      );

    const apiKey = await failure(getTeam("t1"), live("apiKey"));
    expect(apiKey._tag).toBe("LinearAuthenticationError");
    expect(apiKey).toMatchObject({ status: 401 });
    await failure(getTeam("t1"), live("oauth"));

    expect(seen).toEqual([
      { url: "https://api.linear.app/graphql", authorization: "k" },
      { url: "https://api.linear.app/graphql", authorization: "Bearer k" },
    ]);
  });

  test("a non-GraphQL HTTP response is GraphQLTransportError", async () => {
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response("<html>", { status: 502 })),
        ),
      ),
    );
    const error = await failure(
      deleteLabel("l1"),
      GraphQLLive.pipe(
        Layer.provideMerge(http),
        Layer.provideMerge(
          CredentialsFromToken({ token: Redacted.make("k"), tokenKind: "apiKey" }),
        ),
      ),
    );
    expect(error).toBeInstanceOf(GraphQLTransportError);
    expect(error).toMatchObject({ status: 502 });
  });

  test("client credentials mint once, reuse the token, and mint again after a 401", async () => {
    const seen: Array<{ url: string; authorization: string | undefined; body: string }> = [];
    let minted = 0;
    let graphql = 0;
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          seen.push({ url: request.url, authorization: request.headers["authorization"], body });
          if (request.url.endsWith("/oauth/token")) {
            minted += 1;
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  access_token: `t${minted}`,
                  token_type: "Bearer",
                  expires_in: 2_592_000,
                  scope: "read write",
                }),
              ),
            );
          }
          graphql += 1;
          return HttpClientResponse.fromWeb(
            request,
            graphql === 2
              ? new Response(
                  JSON.stringify({
                    errors: [
                      {
                        message: "Authentication required, not authenticated",
                        extensions: { code: "AUTHENTICATION_ERROR", type: "authentication error" },
                      },
                    ],
                  }),
                  { status: 401 },
                )
              : new Response(JSON.stringify({ data: { team: { id: "t1", key: "ENG" } } })),
          );
        }),
      ),
    );
    const live = GraphQLLive.pipe(
      Layer.provideMerge(
        CredentialsFromClientCredentials({
          clientId: "id",
          clientSecret: Redacted.make("secret"),
          scopes: ["read", "write"],
        }),
      ),
      Layer.provideMerge(http),
    );
    const program = Effect.gen(function* () {
      yield* getTeam("t1");
      yield* Effect.result(getTeam("t1"));
      yield* getTeam("t1");
    });
    await Effect.runPromise(program.pipe(Effect.provide(live)));

    expect(seen.map(({ url, authorization }) => [url, authorization])).toEqual([
      ["https://api.linear.app/oauth/token", `Basic ${btoa("id:secret")}`],
      ["https://api.linear.app/graphql", "Bearer t1"],
      ["https://api.linear.app/graphql", "Bearer t1"],
      ["https://api.linear.app/oauth/token", `Basic ${btoa("id:secret")}`],
      ["https://api.linear.app/graphql", "Bearer t2"],
    ]);
    expect(seen[0]?.body).toBe("grant_type=client_credentials&scope=read%2Cwrite");
  });

  test.each([
    ["no answer", unreachable, { _tag: "TransportError" }],
    ["a 401", answering(401), { _tag: "StatusCodeError", response: { status: 401 } }],
    ["a 500", answering(500), { _tag: "StatusCodeError", response: { status: 500 } }],
  ])("a login that gets %s fails without the client secret", async (_, http, reason) => {
    const live = GraphQLLive.pipe(
      Layer.provideMerge(
        CredentialsFromClientCredentials({
          clientId: "id",
          clientSecret: Redacted.make("fake-client-secret"),
          scopes: ["read"],
        }),
      ),
      Layer.provideMerge(http),
    );
    const error = await Effect.runPromise(
      deleteLabel("l1").pipe(Effect.flip, Effect.provide(live)),
    );
    expect(error).toMatchObject({ _tag: "GraphQLTransportError", cause: { reason } });
    const printed = inspect(error, { depth: Infinity, customInspect: false });
    expect(printed).not.toContain("fake-client-secret");
    expect(printed).not.toContain(btoa("id:fake-client-secret"));
  });

  test("a login whose answer is not JSON does not quote the answer", async () => {
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("fake-token"))),
      ),
    );
    const live = GraphQLLive.pipe(
      Layer.provideMerge(
        CredentialsFromClientCredentials({
          clientId: "id",
          clientSecret: Redacted.make("secret"),
          scopes: ["read"],
        }),
      ),
      Layer.provideMerge(http),
    );
    const error = await Effect.runPromise(
      deleteLabel("l1").pipe(Effect.flip, Effect.provide(live)),
    );
    expect(error).toBeInstanceOf(GraphQLTransportError);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toContain("fake");
  });
});
