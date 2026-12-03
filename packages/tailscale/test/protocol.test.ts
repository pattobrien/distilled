import * as Category from "@distilled.cloud/core/category";
import {
  mockHttpClient,
  runValidationModes,
  type MockResponse,
} from "@distilled.cloud/dev/testing";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { describe, expect, test } from "vitest";
import { fromApiKey } from "../src/credentials.ts";
import type { TailscaleOpContext } from "../src/protocol.ts";
import * as Retry from "../src/retry.ts";
import {
  getPolicyFile,
  getPolicyFileDetails,
  listUserInvites,
  PolicyFileRejected,
  previewRuleMatches,
  setPolicyFile,
} from "../src/services/tailscale.ts";

describe("Null list bodies", () => {
  test("a null list body is an empty list in both modes", async () => {
    const { lenient, strict } = await runValidationModes(
      listUserInvites({ tailnet: "-" }).pipe(
        Retry.none,
        Effect.provide(fromApiKey({ apiKey: Redacted.make("test") })),
      ),
      { body: "null" },
    );
    expect(lenient).toMatchObject({ _tag: "Success", success: [] });
    expect(strict).toMatchObject({ _tag: "Success", success: [] });
  });
});

describe("Raw-text responses", () => {
  const HUJSON = `// keep me\n{\n  "acls": [],\n}\n`;

  test("getPolicyFile returns the HuJSON text in both modes", async () => {
    const { lenient, strict } = await runValidationModes(
      getPolicyFile({ tailnet: "-" }).pipe(
        Retry.none,
        Effect.provide(fromApiKey({ apiKey: Redacted.make("test") })),
      ),
      {
        body: HUJSON,
        headers: { "content-type": "application/hujson", etag: '"e1"' },
      },
    );
    const success = {
      _tag: "Success",
      success: { body: HUJSON, eTag: '"e1"' },
    };
    expect(lenient).toMatchObject(success);
    expect(strict).toMatchObject(success);
  });
});

describe("Policy file operations", () => {
  const HUJSON = `// candidate\n{\n  "acls": [],\n}\n`;
  const seen: Array<HttpClientRequest.HttpClientRequest> = [];

  const bodyOf = (request: HttpClientRequest.HttpClientRequest): string =>
    request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";

  const call = <A, E>(effect: Effect.Effect<A, E, TailscaleOpContext>, response: MockResponse) =>
    Effect.runPromise(
      effect.pipe(
        Retry.none,
        Effect.provide(fromApiKey({ apiKey: Redacted.make("test") })),
        Effect.provide(
          mockHttpClient((request) => {
            seen.push(request);
            return response;
          }),
        ),
        Effect.result,
      ),
    );

  const failureOf = <A, E>(result: Result.Result<A, E>) =>
    Result.isFailure(result) ? result.failure : undefined;

  test("previewRuleMatches sends the candidate policy as HuJSON text", async () => {
    seen.length = 0;
    const result = await call(
      previewRuleMatches({
        tailnet: "-",
        type: "user",
        previewFor: "user1@example.com",
        body: HUJSON,
      }),
      { body: JSON.stringify({ matches: [], type: "user", previewFor: "user1@example.com" }) },
    );
    expect(result).toMatchObject({ _tag: "Success", success: { matches: [] } });
    const [request] = seen;
    expect(request!.method).toBe("POST");
    expect(request!.url).toBe(
      "https://api.tailscale.com/api/v2/tailnet/-/acl/preview?type=user&previewFor=user1%40example.com",
    );
    expect(request!.headers["content-type"]).toBe("application/hujson");
    expect(bodyOf(request!)).toBe(HUJSON);
  });

  test("a 400 from setPolicyFile is PolicyFileRejected with the failing tests", async () => {
    const data = [
      { user: "user1@example.com", errors: ['address "2.2.2.2:22": want: Drop, got: Accept'] },
      { user: "group:unknown@example.com", warnings: ["group is not syncing from SCIM"] },
    ];
    const result = await call(setPolicyFile({ tailnet: "-", body: HUJSON }), {
      status: 400,
      body: JSON.stringify({ message: "test(s) failed", data }),
    });
    const error = failureOf(result);
    expect(error).toBeInstanceOf(PolicyFileRejected);
    expect(error).toMatchObject({ message: "test(s) failed", body: { data } });
    expect(Category.isBadRequestError(error)).toBe(true);
  });

  test("a 400 without findings is PolicyFileRejected with the message", async () => {
    const result = await call(
      previewRuleMatches({ tailnet: "-", type: "user", previewFor: "u@example.com", body: "{" }),
      { status: 400, body: JSON.stringify({ message: "line 1, column 2: unexpected EOF" }) },
    );
    const error = failureOf(result);
    expect(error).toBeInstanceOf(PolicyFileRejected);
    expect(error).toMatchObject({ message: "line 1, column 2: unexpected EOF" });
    expect(error).not.toHaveProperty("body.data");
  });

  test("getPolicyFileDetails asks for details and decodes the JSON in both modes", async () => {
    const requests: Array<HttpClientRequest.HttpClientRequest> = [];
    const { lenient, strict } = await runValidationModes(
      getPolicyFileDetails({ tailnet: "-" }).pipe(
        Retry.none,
        Effect.provide(fromApiKey({ apiKey: Redacted.make("test") })),
      ),
      (request) => {
        requests.push(request);
        return {
          headers: { "content-type": "application/json", etag: '"e1"' },
          body: JSON.stringify({
            acl: Base64.encode(HUJSON),
            warnings: ['"group:example": user not found: "user1@example.com"'],
            errors: null,
          }),
        };
      },
    );
    const success = {
      _tag: "Success",
      success: {
        acl: Base64.encode(HUJSON),
        warnings: ['"group:example": user not found: "user1@example.com"'],
        errors: null,
        eTag: '"e1"',
      },
    };
    expect(lenient).toMatchObject(success);
    expect(strict).toMatchObject(success);
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url).toBe("https://api.tailscale.com/api/v2/tailnet/-/acl?details=true");
  });
});
