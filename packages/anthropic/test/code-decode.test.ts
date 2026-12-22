import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { describe, expect, test } from "vitest";
import { decodeError, decodeMessageNotice } from "../src/code-decode.ts";

const fixture = (file: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/code/${file}.json`, import.meta.url), "utf8"));
const refusal = fixture("errors/writeChannelProjectFiles.400").response;

const failureOf = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));

describe("decodeMessageNotice", () => {
  test.each(["decide", "decision.open", "decisionCard.chosen", "duetCard.open"])(
    "reads the recorded %s notice",
    async (name) => {
      const { body } = fixture(`objects/CodeMessage.${name}`);
      expect(await Effect.runPromise(decodeMessageNotice(body))).toEqual(JSON.parse(body));
    },
  );

  test("keeps an unknown kind, an unknown tool and unknown fields", async () => {
    const notice = { kind: "new_kind", tool: "new_tool", new_field: { nested: [1] } };
    expect(await Effect.runPromise(decodeMessageNotice(JSON.stringify(notice)))).toEqual(notice);
  });

  test.each(["", "Hello", "null", "[]", '{"text":"a"}', '{"kind":1}'])(
    "refuses %j",
    async (body) => {
      expect(await failureOf(decodeMessageNotice(body))).toMatchObject({ _tag: "DecodeError" });
    },
  );
});

describe("decodeError", () => {
  test("keeps an unknown reason and unknown fields", async () => {
    const body = { ...refusal, error: { ...refusal.error, reason: "new_reason", new_field: 1 } };
    expect(await Effect.runPromise(decodeError(body))).toEqual(body);
  });

  test.each([undefined, null, "upstream error", {}, { type: "error" }])(
    "refuses %j",
    async (body) => {
      expect(await failureOf(decodeError(body))).toMatchObject({ _tag: "DecodeError" });
    },
  );
});
