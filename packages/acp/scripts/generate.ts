#!/usr/bin/env -S node --conditions=bun
import type { SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { runJsonRpcGeneratorCli } from "@distilled.cloud/dev/codegen/jsonrpc-cli";

const NULLABLE_TRAIT = "com.distilled.openapi#nullable";
const SENSITIVE_TRAIT = "smithy.api#sensitive";
const SOURCE = ".generated-specs (specs/spec-mirror-acp)";

const shapes: SdkSpec = {
  nullableTrait: NULLABLE_TRAIT,
  unionStyle: "untagged",
  memberTraitPipes: { [SENSITIVE_TRAIT]: "SensitiveValue" },
  memberTsType: (m) =>
    SENSITIVE_TRAIT in m.traits
      ? `string | Redacted.Redacted<string>${m.nullable ? " | null" : ""}`
      : undefined,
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

runJsonRpcGeneratorCli({
  description: "Generate the ACP Effect SDK from the protocol's JSON Schema",
  root: `${import.meta.dirname}/..`,
  convert: () => import("./convert.ts"),
  spec: (_model, version) => {
    const v = version.toUpperCase();
    return {
      shapes,
      shapesModule: `../${version}.ts`,
      sourceNote: SOURCE,
      runtime: {
        protocolModule: "../../protocol.ts",
        protocol: "AcpProtocol",
        connection: "AcpConnection",
        requestError: `Acp${v}OpError`,
        notificationError: "AcpNotificationError",
        handlerError: `Acp${v}HandlerError`,
        errorsModule: "../../errors.ts",
        serviceErrors: `Acp${v}ServiceErrors`,
      },
    };
  },
});
