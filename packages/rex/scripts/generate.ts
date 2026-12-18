#!/usr/bin/env -S node --conditions=bun
import * as fs from "node:fs";
import type { SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { runJsonRpcGeneratorCli } from "@distilled.cloud/dev/codegen/jsonrpc-cli";
import type { JsonRpcEmitOptions } from "@distilled.cloud/dev/codegen/jsonrpc-emit";

const REVISION_FILE = `${import.meta.dirname}/../src/connection.ts`;
const REVISION_LINE = /^export const API_REVISION = \d+;$/m;

const pinApiRevision = (model: { readonly shapes?: Record<string, unknown> }): void => {
  const versions = Object.values(model.shapes ?? {}).flatMap((shape) =>
    typeof shape === "object" &&
    shape !== null &&
    "type" in shape &&
    shape.type === "service" &&
    "version" in shape
      ? [shape.version]
      : [],
  );
  const [version] = versions;
  if (versions.length !== 1 || typeof version !== "string" || !/^\d+$/.test(version)) {
    throw new Error(`a Rex model needs one service whose version is an API revision`);
  }
  const source = fs.readFileSync(REVISION_FILE, "utf8");
  if (!REVISION_LINE.test(source)) {
    throw new Error(`no \`export const API_REVISION = <n>;\` line in ${REVISION_FILE}`);
  }
  const pinned = source.replace(REVISION_LINE, `export const API_REVISION = ${version};`);
  if (pinned !== source) fs.writeFileSync(REVISION_FILE, pinned);
};

const NULLABLE_TRAIT = "com.distilled.openapi#nullable";
const SENSITIVE_TRAIT = "smithy.api#sensitive";

const shapes: SdkSpec = {
  nullableTrait: NULLABLE_TRAIT,
  unionStyle: "untagged",
  memberTraitPipes: { [SENSITIVE_TRAIT]: "SensitiveValue" },
  postProcess: (code) =>
    code.includes("SensitiveValue(")
      ? code.replace(
          `import * as S from "@distilled.cloud/core/schema-lite";\n`,
          `import { SensitiveValue } from "@distilled.cloud/core/protocol-rest";\n` +
            `import * as S from "@distilled.cloud/core/schema-lite";\n` +
            `import type * as Redacted from "effect/Redacted";\n`,
        )
      : code,
};

const hasOperations = (model: { readonly shapes?: Record<string, unknown> }): boolean =>
  Object.values(model.shapes ?? {}).some(
    (shape) =>
      typeof shape === "object" && shape !== null && "type" in shape && shape.type === "operation",
  );

const specFor = (resource: string, operations: boolean): JsonRpcEmitOptions => ({
  shapes,
  shapesModule: `../${resource}.ts`,
  sourceNote: ".generated-specs (specs/spec-mirror-rex)",
  ...(operations ? { peers: ["client"] } : {}),
  runtime: {
    protocolModule: "../../protocol.ts",
    protocol: "RexProtocol",
    connection: "RexConnection",
    requestError: "RexOpError",
    notificationError: "RexNotificationError",
    handlerError: "RexHandlerError",
    errorsModule: "../../errors.ts",
    serviceErrors: "RexServiceErrors",
  },
});

runJsonRpcGeneratorCli({
  description: "Generate the Rex Effect SDK from the server's API description",
  root: `${import.meta.dirname}/..`,
  convert: () => import("./convert.ts"),
  spec: (model, resource) => {
    pinApiRevision(model);
    return specFor(resource, hasOperations(model));
  },
});
