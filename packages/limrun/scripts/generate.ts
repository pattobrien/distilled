#!/usr/bin/env -S node --conditions=bun
/**
 * generate — compile the Limrun Smithy model (converted in-process by
 * scripts/convert.ts) into the Limrun Effect SDK.
 *
 * Output: src/services/limrun.ts  +  src/services/index.ts
 *
 * Limrun is bearer-key REST JSON. Instance lists page after the last item's
 * id (`paginateAfterLastItem`), snapshot lists by `offset`/`nextOffset`
 * (`paginateCursor`). The RFC-6902 patches in patches/*.json apply to the
 * Smithy model via finalizeConvert in scripts/convert.ts — never here.
 */
import { runGeneratorCli } from "@distilled.cloud/dev/codegen/cli";
import { type SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import {
  ERROR_MATCHERS_TRAIT,
  NULLABLE_TRAIT,
  RAW_RESPONSE_TRAIT,
} from "@distilled.cloud/dev/codegen/openapi";
import { JSON_PRELUDE, TS_JSON_PRELUDE } from "@distilled.cloud/dev/codegen/prelude";

const SENSITIVE_TRAIT = "smithy.api#sensitive";

const spec: SdkSpec = {
  nullableTrait: NULLABLE_TRAIT,
  errorMatchersTrait: ERROR_MATCHERS_TRAIT,

  prelude: JSON_PRELUDE,
  tsPrelude: TS_JSON_PRELUDE,

  extraBindings: [
    {
      // Sole member of a synthesized wrapper for bare array/scalar response
      // bodies — as a response's sole member, the response IS the payload.
      trait: RAW_RESPONSE_TRAIT,
      binding: "rawResponse",
      pipe: "T.RawResponse()",
      rootPipe: "T.RawResponseRoot()",
    },
  ],

  // Sensitive strings (instance tokens, signed URLs, access tokens): Redacted
  // on the way out, `string | Redacted` accepted on the way in.
  memberTraitPipes: {
    [SENSITIVE_TRAIT]: "T.SensitiveValue",
  },
  memberTsType: (m) =>
    SENSITIVE_TRAIT in m.traits
      ? `string | Redacted.Redacted<string>${m.nullable ? " | null" : ""}`
      : undefined,

  // A `oneOf` in the spec is a plain value alternative — the TS type is the
  // case union, the schema stays opaque.
  union: ({ name, caseTargets, tsRef }) => [
    `export type ${name} = ${caseTargets.map(tsRef).join(" | ") || "unknown"};`,
    `export const ${name} = /*@__PURE__*/ S.Unknown as any as S.Schema<${name}>;\n`,
  ],

  paginationProfiles: {
    keyset: {
      strategy: "paginateAfterLastItem",
      requires: () => ["inputToken", "outputToken", "items"],
      itemsFallback: "",
    },
    cursor: {
      strategy: "paginateCursor",
      itemsFallback: "",
    },
  },
  // `patches/pagination.json` stamps `mode: "keyset"` on instance lists and
  // `mode: "cursor"` on snapshot lists.
  paginationProfileFor: (trait) => (trait.mode === "keyset" ? "keyset" : "cursor"),

  sourceNote: ".generated-specs (specs/spec-mirror-limrun/specs/openapi.yaml)",

  operationDecl: {
    contextType: "LimrunOpContext",
    commonErrorType: "LimrunOpError",
    serviceErrors: "LimrunServiceErrors",
    protocol: "LimrunProtocol",
    retry: "Retry.Retry",
  },

  // `effect/Redacted` is only referenced by modules with sensitive members —
  // import it exactly there.
  postProcess: (code) =>
    code.includes("Redacted.Redacted<")
      ? code.replace(
          `import * as S from "@distilled.cloud/core/schema-lite";`,
          `import * as S from "@distilled.cloud/core/schema-lite";\nimport * as Redacted from "effect/Redacted";`,
        )
      : code,
};

runGeneratorCli({
  description: "Generate the Limrun Effect SDK from the Smithy model",
  convert: () => import("./convert.ts"),
  root: `${import.meta.dirname}/..`,
  patchesDir: false,
  spec: () => spec,
});
