import { mockHttpClient } from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import * as Models from "../src/services/models.ts";

const headersSentWith = async (config: Parameters<typeof credentials>[0]) => {
  let headers: Record<string, string | undefined> = {};
  const http = mockHttpClient((request) => {
    headers = request.headers;
    return { body: "{}" };
  });
  await Effect.runPromise(Models.listModels({}).pipe(Effect.provide([http, credentials(config)])));
  return headers;
};

test("an auth token is sent as a bearer in place of the API key", async () => {
  const headers = await headersSentWith({
    apiKey: Redacted.make("key"),
    authToken: Redacted.make("token"),
  });
  expect(headers.authorization).toBe("Bearer token");
  expect(headers).not.toHaveProperty("x-api-key");
});

test("the organization is sent only when the credentials name one", async () => {
  const apiKey = Redacted.make("key");
  expect(await headersSentWith({ apiKey, organizationUuid: "org" })).toMatchObject({
    "x-organization-uuid": "org",
  });
  expect(await headersSentWith({ apiKey })).not.toHaveProperty("x-organization-uuid");
});

test("the credentials need an API key or an auth token", () => {
  const authToken = Redacted.make("token");
  credentials({ apiKey: Redacted.make("key") });
  credentials({ authToken, organizationUuid: "org" });
  // @ts-expect-error neither is given
  credentials({ organizationUuid: "org" });
});
