#!/usr/bin/env -S node --conditions=bun
/**
 * generate — compile the ACP Smithy models (converted in-process by
 * scripts/convert.ts) into the ACP Effect SDK.
 *
 * Output: src/services/acp.ts (v1)  +  src/services/v2-client.ts  +
 *         src/services/index.ts
 *
 * Every operation is a JSON-RPC message on the connection a `connect` opens
 * (src/connection.ts). The RFC-6902 patches in patches/*.json apply to the
 * Smithy models via finalizeConvert in scripts/convert.ts — never here.
 */

import { runGeneratorCli } from "@distilled.cloud/dev/codegen/cli";
import { type SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { messageEmission } from "@distilled.cloud/dev/codegen/messages";
import { ERROR_MATCHERS_TRAIT, NULLABLE_TRAIT } from "@distilled.cloud/dev/codegen/openapi";
import { JSON_PRELUDE, TS_JSON_PRELUDE } from "@distilled.cloud/dev/codegen/prelude";

const SENSITIVE_TRAIT = "smithy.api#sensitive";

const OPEN_TAG_TRAIT = "com.agentclientprotocol#openTag";

const spec = (model: any): SdkSpec => ({
  nullableTrait: NULLABLE_TRAIT,
  errorMatchersTrait: ERROR_MATCHERS_TRAIT,
  prelude: JSON_PRELUDE,
  tsPrelude: TS_JSON_PRELUDE,
  unionStyle: "untagged",
  memberTraitPipes: {
    [SENSITIVE_TRAIT]: "T.SensitiveValue",
  },
  memberTsType: (member) => (OPEN_TAG_TRAIT in member.traits ? "T.OpenTag" : undefined),
  sourceNote: `.generated-specs (${model.metadata.acp.spec})`,
  ...messageEmission({
    protocol: "AcpProtocol",
    connection: "AcpConnection",
    commonErrorType: "AcpOpError",
    from: "../protocol.ts",
    sourceNote: `.generated-specs (${model.metadata.acp.spec})`,
  }),
});

runGeneratorCli({
  description: "Generate the ACP Effect SDK from the Smithy models",
  convert: () => import("./convert.ts"),
  root: `${import.meta.dirname}/..`,
  barrelExportName: (resource) => (resource === "v2-client" ? "v2Client" : resource),
  patchesDir: false,
  spec,
});
