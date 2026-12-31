#!/usr/bin/env -S node --conditions=bun
/**
 * generate — turn the Smithy JSON models in .generated-specs into the Claude
 * Platform (Anthropic) Effect SDK.
 *
 * Input:  .generated-specs/<area>.json  (written by scripts/convert.ts)
 * Output: src/services/<area>.ts  +  src/services/index.ts, and
 *         src/internal/code_schemas.ts (the `x-export` schemas, which the
 *         package's exports do not serve)
 *
 * Anthropic keeps its wire member names verbatim (snake_case — `max_tokens`,
 * `after_id`, `has_more`) on the TS surface, the spelling its docs use, so
 * there is no memberName mapping. Module files are named after the area slug
 * (`beta_sessions.ts`) while the barrel exports them camelCased
 * (`betaSessions.createSession`). The RFC-6902 patches in patches/<area>/
 * apply to the Smithy models via finalizeConvert in scripts/convert.ts —
 * never here.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { runGeneratorCli } from "@distilled.cloud/dev/codegen/cli";
import { formatGenerated } from "@distilled.cloud/dev/codegen/format";
import { generateService, type SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { streamMediaTypeOf, streamsSseEvents } from "@distilled.cloud/dev/codegen/members";
import {
  BOOLEAN_CONST_TRAIT,
  ERROR_MATCHERS_TRAIT,
  NULLABLE_TRAIT,
  OPEN_TAG_TRAIT,
  RAW_RESPONSE_TRAIT,
} from "@distilled.cloud/dev/codegen/openapi";
import { JSON_PRELUDE, TS_JSON_PRELUDE } from "@distilled.cloud/dev/codegen/prelude";
import * as Effect from "effect/Effect";
import { EXPORT_TRAIT } from "./export-trait.ts";

const SENSITIVE_TRAIT = "smithy.api#sensitive";

/** `beta_memory_stores` → `betaMemoryStores` (the barrel's export name). */
const camel = (slug: string): string =>
  slug
    .split("_")
    .filter(Boolean)
    .map((s, i) => (i === 0 ? s : s.charAt(0).toUpperCase() + s.slice(1)))
    .join("");

const isCodeModel = (model: { readonly shapes: object }): boolean =>
  Object.keys(model.shapes).some((id) => id.startsWith("com.anthropic.code_"));

const isArtifactsModel = (model: { readonly shapes: object }): boolean =>
  Object.keys(model.shapes).some((id) => id.startsWith("com.anthropic.artifacts_mcp#"));

const spec: SdkSpec = {
  nullableTrait: NULLABLE_TRAIT,
  errorMatchersTrait: ERROR_MATCHERS_TRAIT,
  // `format: binary` members (multipart file parts) take bytes; the REST
  // protocol sends each as a binary form part.
  prelude: {
    ...JSON_PRELUDE,
    Blob: "S.Union([S.instanceOf(Blob), S.instanceOf(Uint8Array), S.instanceOf(ArrayBuffer)])",
  },
  tsPrelude: {
    ...TS_JSON_PRELUDE,
    Blob: "Blob | Uint8Array | ArrayBuffer",
  },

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

  // Sensitive strings (API keys, tokens, signing secrets): Redacted both ways:
  // decoded values arrive Redacted, and a caller sends Redacted.
  memberTraitPipes: {
    [SENSITIVE_TRAIT]: "T.SensitiveValue",
  },

  memberTsType: (member) => {
    if (OPEN_TAG_TRAIT in member.traits) return "OpenTag";
    const constant = member.traits[BOOLEAN_CONST_TRAIT];
    return constant === undefined ? undefined : String(constant.value);
  },

  // The spec's `oneOf`s (content blocks, tools, events) are discriminated
  // by a `type` member whose wire name is the TS name, so the TS type is
  // the case union and the schema stays opaque.
  union: ({ name, caseTargets, tsRef }) => [
    `export type ${name} = ${caseTargets.map(tsRef).join(" | ") || "unknown"};`,
    `export const ${name} = /*@__PURE__*/ S.Unknown as any as S.Schema<${name}>;\n`,
  ],

  extraRoots: (_operations, shapes) =>
    Object.keys(shapes).filter((id) => shapes[id].traits?.[EXPORT_TRAIT] !== undefined),

  // Two pagination profiles, stamped in scripts/convert.ts (see
  // `paginationFor` there): `after_id` → `last_id` while `has_more` (relay),
  // and `page` → `next_page` or `cursor` → the next cursor until it is null
  // (cursor).
  paginationProfiles: {
    relay: {
      strategy: "paginateRelay",
      itemsFallback: "data",
    },
    cursor: {
      strategy: "paginateCursor",
      itemsFallback: "data",
    },
  },
  paginationProfileFor: (trait) => trait.mode,

  streams: true,
  operationDecl: {
    extraConfig: (ctx) =>
      streamsSseEvents(ctx.op.def.traits)
        ? ["framing: T.sseEvents"]
        : streamMediaTypeOf(ctx.op.def.traits) === "text/event-stream"
          ? ["framing: T.sse"]
          : [],
    contextType: "AnthropicOpContext",
    commonErrorType: "AnthropicOpError",
    serviceErrors: "AnthropicServiceErrors",
    protocol: "AnthropicProtocol",
    retry: "Retry.Retry",
  },

  // `effect/Redacted` and `OpenTag` are only referenced by some modules —
  // import each exactly there.
  postProcess: (code) => {
    const imports = [
      ...(code.includes("Redacted.Redacted<")
        ? [`import * as Redacted from "effect/Redacted";`]
        : []),
      ...(/: OpenTag\b/.test(code)
        ? [`import type { OpenTag } from "@distilled.cloud/core/open-tag";`]
        : []),
    ];
    const anchor = `import * as S from "@distilled.cloud/core/schema-lite";`;
    return code.replace(anchor, [anchor, ...imports].join("\n"));
  },
};

const artifactsSpec: SdkSpec = {
  ...spec,
  sourceNote: ".generated-specs (specs/artifacts.json, artifacts-tools.json)",
  operationDecl: {
    contextType: "AnthropicOpContext",
    commonErrorType: "AnthropicOpError",
    serviceErrors: "AnthropicServiceErrors",
    protocol: "ArtifactsProtocol",
    retry: "Retry.Retry",
  },
};

const root = path.resolve(import.meta.dirname, "..");

const schemasFile = path.join(root, "src/internal/code_schemas.ts");
const schemaModules: string[] = [];

const collectExportedSchemas = (model: any, sourceNote: string): void => {
  if (!Object.values<any>(model.shapes).some((shape) => shape.traits?.[EXPORT_TRAIT])) return;
  const shapes = Object.fromEntries(
    Object.entries<any>(model.shapes).filter(([, shape]) => shape.type !== "operation"),
  );
  for (const [id, shape] of Object.entries(shapes)) {
    if (shape.type === "service") shapes[id] = { ...shape, operations: [] };
  }
  const { code } = generateService(structuredClone({ ...model, shapes }), { ...spec, sourceNote });
  schemaModules.push(code);
};

runGeneratorCli({
  description: "Generate the Claude Platform (Anthropic) Effect SDK from the Smithy models",
  convert: () => import("./convert.ts"),
  root,
  patchesDir: false,
  unstableOutDir: "src/unstable-services",
  barrelExportName: camel,
  spec: (model) => {
    if (isArtifactsModel(model)) return artifactsSpec;
    const sourceNote = `.generated-specs (specs/${isCodeModel(model) ? "code.json" : "spec-mirror-anthropic/specs/openapi.json"})`;
    collectExportedSchemas(model, sourceNote);
    return { ...spec, sourceNote };
  },
  finalize: (dir) =>
    Effect.gen(function* () {
      yield* formatGenerated(dir);
      if (schemaModules.length === 0) return;
      yield* Effect.sync(() => {
        mkdirSync(path.dirname(schemasFile), { recursive: true });
        writeFileSync(schemasFile, schemaModules.splice(0).join("\n"));
      });
      yield* formatGenerated(path.dirname(schemasFile));
    }),
});
