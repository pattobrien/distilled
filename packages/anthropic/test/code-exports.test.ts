import { readFileSync } from "node:fs";
import { decoderFor } from "@distilled.cloud/core/response-validation-strict";
import type * as Schema from "effect/Schema";
import { describe, expect, test } from "vitest";
import {
  CodeDecisionCard,
  CodeError,
  CodeMessageNotice,
} from "../src/unstable-services/code_channels.ts";

const decode = <T>(schema: Schema.Schema<T>, value: unknown): T => {
  const matches = (input: unknown): input is T => decoderFor(schema.ast)(input) === undefined;
  if (matches(value)) return value;
  throw decoderFor(schema.ast)(value);
};

const fixture = (file: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/code/${file}.json`, import.meta.url), "utf8"));
const messageOf = (name: string) => fixture(`objects/CodeMessage.${name}`);
const noticeOf = (name: string) => decode(CodeMessageNotice, JSON.parse(messageOf(name).body));

describe("CodeMessageNotice", () => {
  test("reads the close of a decision", () => {
    expect(noticeOf("decide")).toMatchObject({
      kind: "activity",
      tool: "decide",
      option_index: 1,
      close: "answered",
    });
  });

  test("reads the outcome shown on an answered card", () => {
    expect(noticeOf("decisionCard.chosen").answers_decision?.outcome).toEqual({
      kind: "answered",
      label: "Coffee",
      by: "session",
      option_index: 1,
    });
  });

  test.each([{ kind: "not_in_the_spec" }, { kind: "activity", tool: "not_in_the_spec" }])(
    "reads %o",
    (notice) => {
      expect(decode(CodeMessageNotice, notice)).toEqual(notice);
    },
  );

  test("refuses a notice without a kind", () => {
    expect(() => decode(CodeMessageNotice, { text: "a" })).toThrow("kind");
  });
});

describe("CodeDecisionCard", () => {
  test.each(["open", "chosen"])("reads the card of a decision that is %s", (state) => {
    expect(messageOf(`decision.${state}`).decision_state.type).toBe(state);
    const { tool, decision } = noticeOf(`decision.${state}`);
    expect(tool).toBe("ask_decision");
    expect(decode(CodeDecisionCard, decision)).toMatchObject({
      question: "Tea or coffee?",
      options: [{ label: "Tea" }, { label: "Coffee" }],
      recommended: 0,
    });
  });

  test("refuses a card without options", () => {
    expect(() => decode(CodeDecisionCard, { question: "a" })).toThrow("options");
  });
});

describe("CodeError", () => {
  const { response } = fixture("errors/writeChannelProjectFiles.400");

  test("reads the reason of a refusal", () => {
    expect(decode(CodeError, response).error.reason).toBe("expected_revision_invalid");
  });

  test("reads a reason that is not in the spec", () => {
    const body = { ...response, error: { ...response.error, reason: "not_in_the_spec" } };
    expect(decode(CodeError, body).error.reason).toBe("not_in_the_spec");
  });

  test("refuses a body without an error", () => {
    expect(() => decode(CodeError, { type: "error" })).toThrow("error");
  });
});
