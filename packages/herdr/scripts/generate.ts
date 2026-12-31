#!/usr/bin/env -S node --conditions=bun
import * as path from "node:path";
import { runGeneratorCli } from "@distilled.cloud/dev/codegen/cli";
import { errorUnionAlias, operationConst, PURE } from "@distilled.cloud/dev/codegen/emit";
import type { OperationEmit, SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { JSONRPC_METHOD_TRAIT } from "@distilled.cloud/dev/codegen/jsonrpc";
import { local } from "@distilled.cloud/dev/codegen/naming";

const STREAMING_TRAIT = "smithy.api#streaming";
const COMMON_ERROR = "HerdrOpError";
const CONTEXT = "HerdrConnection";
const LITE_IMPORT = `import * as S from "@distilled.cloud/core/schema-lite";\n`;
const PROTOCOL_IMPORT = `  HerdrProtocol,\n`;

interface Shape {
  readonly type: string;
  readonly members?: Readonly<Record<string, { readonly target: string }>>;
  readonly output?: { readonly target: string };
  readonly traits?: Readonly<Record<string, unknown>>;
}

const insertAfter = (code: string, line: string, added: string): string => {
  if (!code.includes(line)) throw new Error(`the generated module has no ${JSON.stringify(line)}`);
  return code.replace(line, `${line}${added}`);
};

const specFor = (shapes: Readonly<Record<string, Shape>>): SdkSpec => {
  const streams = new Set(
    Object.entries(shapes).flatMap(([id, shape]) =>
      shape.traits !== undefined && STREAMING_TRAIT in shape.traits ? [id] : [],
    ),
  );
  const streamedBy = (output: string | undefined): readonly string[] =>
    Object.values(shapes[output ?? ""]?.members ?? {})
      .map(({ target }) => target)
      .filter((target) => streams.has(target));
  const streamErrors = new Map<string, string>();
  for (const [id, shape] of Object.entries(shapes)) {
    if (shape.type !== "operation") continue;
    for (const stream of streamedBy(shape.output?.target)) {
      if (streamErrors.has(stream)) throw new Error(`two operations return the stream ${stream}`);
      streamErrors.set(stream, `${local(id)}Error`);
    }
  }

  const operation = (ctx: OperationEmit): string => {
    const method = ctx.op.def.traits?.[JSONRPC_METHOD_TRAIT];
    if (typeof method !== "string") throw new Error(`${ctx.op.id} has no wire method`);
    const held = streamedBy(ctx.op.def.output?.target).length > 0;
    return [
      errorUnionAlias(ctx.opName, ctx.errorNames, COMMON_ERROR),
      ...(ctx.doc === undefined ? [] : [`/** ${ctx.doc} */`]),
      operationConst({
        exportName: ctx.exportName,
        typeAnnotation: `API.OperationMethod<\n  ${ctx.inputName},\n  ${ctx.outputTsType},\n  ${ctx.opName}Error,\n  ${CONTEXT}${held ? " | Scope.Scope" : ""}\n>`,
        factory: "API.makeCall",
        pure: PURE,
        config: `{\n${[
          `input: ${ctx.inputName}`,
          `output: ${ctx.outputSchema}`,
          `errors: [${ctx.errorNames.join(", ")}]`,
          `serviceErrors: HerdrServiceErrors`,
          `protocol: ${held ? "HerdrStreamProtocol" : "HerdrProtocol"}`,
          `operationName: ${JSON.stringify(method)}`,
          ...ctx.telemetry,
          ...(ctx.retryPolicy === undefined ? [] : [ctx.retryPolicy]),
        ]
          .map((line) => `  ${line},\n`)
          .join("")}}`,
      }),
    ].join("\n");
  };

  return {
    sourceNote: ".generated-specs (scripts/specs)",
    nullableTrait: "com.distilled.openapi#nullable",
    unionStyle: "untagged",
    memberTraitPipes: { "smithy.api#sensitive": "T.SensitiveValue" },
    errorMatchersTrait: "com.distilled.openapi#errorMatchers",
    errors: { responseFields: false },
    memberSchema: (m, ref) =>
      streams.has(m.target) ? `T.EventStream(${ref(m.target)})` : undefined,
    memberTsType: (m, tsRef) => {
      const error = streamErrors.get(m.target);
      return error === undefined ? undefined : `Stream.Stream<${tsRef(m.target)}, ${error}>`;
    },
    operationDecl: {
      contextType: CONTEXT,
      commonErrorType: COMMON_ERROR,
      serviceErrors: "HerdrServiceErrors",
      protocol: "HerdrProtocol",
    },
    operation,
    postProcess: (code) =>
      streamErrors.size === 0
        ? code
        : insertAfter(
            insertAfter(code, PROTOCOL_IMPORT, `  HerdrStreamProtocol,\n`),
            LITE_IMPORT,
            `import type * as Scope from "effect/Scope";\nimport type * as Stream from "effect/Stream";\n`,
          ),
  };
};

runGeneratorCli({
  description: "Generate the herdr Effect SDK from the server's API schema",
  root: path.resolve(import.meta.dirname, ".."),
  convert: () => import("./convert.ts"),
  spec: (model) => specFor(model.shapes),
});
