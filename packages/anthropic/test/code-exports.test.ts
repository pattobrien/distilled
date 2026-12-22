import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type {
  CodeDecisionCard,
  CodeError,
  CodeMessageNotice,
} from "../src/unstable-services/code_channels.ts";
import { mismatch } from "./code-spec.ts";

interface Exported {
  CodeMessageNotice: CodeMessageNotice;
  CodeDecisionCard: CodeDecisionCard;
  CodeError: CodeError;
}

const problemWith = (name: keyof Exported, value: unknown) =>
  mismatch({ $ref: `#/components/schemas/${name}` }, value);

const decode = <Name extends keyof Exported>(name: Name, value: unknown): Exported[Name] => {
  const matches = (input: unknown): input is Exported[Name] =>
    problemWith(name, input) === undefined;
  if (matches(value)) return value;
  throw new Error(problemWith(name, value));
};

const fixture = (file: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/code/${file}.json`, import.meta.url), "utf8"));
const messageOf = (name: string) => fixture(`objects/CodeMessage.${name}`);
const noticeOf = (name: string) => decode("CodeMessageNotice", JSON.parse(messageOf(name).body));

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

  test.each<CodeMessageNotice>([
    { kind: "not_in_the_spec" },
    { kind: "activity", tool: "not_in_the_spec" },
    {
      kind: "widget",
      answers_decision: {
        channel: "a",
        card: "a",
        outcome: { kind: "not_in_the_spec", label: "a", by: "a" },
      },
    },
  ])("reads %o", (notice) => {
    expect(decode("CodeMessageNotice", notice)).toEqual(notice);
  });

  test("refuses a notice without a kind", () => {
    expect(() => decode("CodeMessageNotice", { text: "a" })).toThrow("kind");
  });
});

describe("CodeDecisionCard", () => {
  test.each(["open", "chosen"])("reads the card of a decision that is %s", (state) => {
    expect(messageOf(`decision.${state}`).decision_state.type).toBe(state);
    const { tool, decision } = noticeOf(`decision.${state}`);
    expect(tool).toBe("ask_decision");
    expect(decode("CodeDecisionCard", decision)).toMatchObject({
      question: "Tea or coffee?",
      options: [{ label: "Tea" }, { label: "Coffee" }],
      recommended: 0,
    });
  });

  test("refuses a card without options", () => {
    expect(() => decode("CodeDecisionCard", { question: "a" })).toThrow("options");
  });
});

describe("CodeError", () => {
  const { response } = fixture("errors/writeChannelProjectFiles.400");

  test("reads the reason of a refusal", () => {
    expect(decode("CodeError", response).error.reason).toBe("expected_revision_invalid");
  });

  test("reads a reason that is not in the spec", () => {
    const body = { ...response, error: { ...response.error, reason: "not_in_the_spec" } };
    expect(decode("CodeError", body).error.reason).toBe("not_in_the_spec");
  });

  test("refuses a body without an error", () => {
    expect(() => decode("CodeError", { type: "error" })).toThrow("error");
  });
});
