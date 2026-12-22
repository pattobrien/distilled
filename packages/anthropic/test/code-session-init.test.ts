import { readFileSync } from "node:fs";
import * as ResponseValidation from "@distilled.cloud/core/response-validation";
import { mockHttpClient } from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { expect, test } from "vitest";
import { credentials } from "../src/credentials.ts";
import {
  listSessionEvents,
  type CodeSessionEventPayload,
} from "../src/unstable-services/code_sessions.ts";
import { mismatch } from "./code-spec.ts";

const init = JSON.parse(
  readFileSync(
    new URL("./fixtures/code/objects/CodeSessionInitPayload.json", import.meta.url),
    "utf8",
  ),
);

const connectorsOf = (payload: CodeSessionEventPayload) =>
  payload.type === "system" && payload.subtype === "init"
    ? (payload.mcp_servers ?? []).map(({ name, status }) => `${name}: ${status}`)
    : [];

const payloadsOf = async (...payloads: ReadonlyArray<object>) => {
  const data = payloads.map((payload, index) => ({
    event_id: "a",
    event_type: "system",
    sequence_num: String(index),
    source: "worker",
    created_at: "2026-01-01T00:00:00Z",
    payload,
  }));
  const page = await listSessionEvents({ session_id: "a" }).pipe(
    Effect.provide([
      mockHttpClient(() => ({ body: JSON.stringify({ data, resume_cursor: "1" }) })),
      credentials({ authToken: Redacted.make("token") }),
      ResponseValidation.strict,
    ]),
    Effect.runPromise,
  );
  return page.data.map((event) => event.payload);
};

test("an init event names the connectors and their statuses", async () => {
  const [first, second] = await payloadsOf(init, { type: "system", subtype: "status" });
  expect(connectorsOf(first!)).toEqual(["example: connected", "example two: pending"]);
  expect(connectorsOf(second!)).toEqual([]);
});

test("a status that is not in the spec is kept", async () => {
  const [server] = init.mcp_servers;
  const payload = { ...init, mcp_servers: [{ ...server, status: "not_in_the_spec" }] };
  expect(mismatch({ $ref: "#/components/schemas/CodeSessionInitPayload" }, payload)).toBe(
    undefined,
  );
  const [received] = await payloadsOf(payload);
  expect(connectorsOf(received!)).toEqual(["example: not_in_the_spec"]);
});

test("an init event may leave out the connectors", async () => {
  const { mcp_servers: _, ...payload } = init;
  expect(mismatch({ $ref: "#/components/schemas/CodeSessionInitPayload" }, payload)).toBe(
    undefined,
  );
  const [received] = await payloadsOf(payload);
  expect(connectorsOf(received!)).toEqual([]);
});
