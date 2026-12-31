#!/usr/bin/env -S node --conditions=bun
/**
 * generate — compile the ACP Smithy models (converted in-process by
 * scripts/convert.ts) into the ACP Effect SDK.
 *
 * Output: a module for each model, in src/unstable-services/ for one of an
 * unstable schema and in src/services/ for the rest. `acp.ts` is the stable
 * v1 client; the others are `<version>-<role>.ts`.
 *
 * Every operation is a JSON-RPC message on the connection a `connect` opens
 * (src/connection.ts). The RFC-6902 patches in patches/ apply to the Smithy
 * models via finalizeConvert in scripts/convert.ts — never here.
 */

import { runGeneratorCli } from "@distilled.cloud/dev/codegen/cli";
import { type SdkSpec } from "@distilled.cloud/dev/codegen/generator";
import { messageEmission } from "@distilled.cloud/dev/codegen/messages";
import { ERROR_MATCHERS_TRAIT, NULLABLE_TRAIT } from "@distilled.cloud/dev/codegen/openapi";
import { JSON_PRELUDE, TS_JSON_PRELUDE } from "@distilled.cloud/dev/codegen/prelude";
import { isUnstable } from "@distilled.cloud/dev/codegen/stability";

const SENSITIVE_TRAIT = "smithy.api#sensitive";

const OPEN_TAG_TRAIT = "com.agentclientprotocol#openTag";

const SOURCES: Record<string, string> = {
  v1: "specs/spec-mirror-acp/specs/schema.json",
  "v1 unstable": "specs/v1/schema.unstable.json",
  v2: "specs/v2/schema.json",
  "v2 unstable": "specs/v2/schema.unstable.json",
};

const spec = (model: any): SdkSpec => {
  const { version, role } = model.metadata.acp;
  const unstable = isUnstable(model);
  const variant = `${version === "v1" ? "" : version.toUpperCase()}${unstable ? "Unstable" : ""}`;
  const agent = role === "agent" ? "Agent" : "";
  const sourceNote = `.generated-specs (${SOURCES[unstable ? `${version} unstable` : version]})`;
  return {
    nullableTrait: NULLABLE_TRAIT,
    errorMatchersTrait: ERROR_MATCHERS_TRAIT,
    prelude: JSON_PRELUDE,
    tsPrelude: TS_JSON_PRELUDE,
    unionStyle: "untagged",
    memberTraitPipes: {
      [SENSITIVE_TRAIT]: "T.SensitiveValue",
    },
    memberTsType: (member) => (OPEN_TAG_TRAIT in member.traits ? "T.OpenTag" : undefined),
    sourceNote,
    ...messageEmission({
      protocol: `Acp${agent}${variant}Protocol`,
      connection: `Acp${agent}Connection`,
      commonErrorType: `Acp${variant}OpError`,
      from: "../protocol.ts",
      handlersFailLikeOperations: true,
      eventHandler: (event) => `on${event.replace(/s$/, "")}`,
      sourceNote,
    }),
  };
};

runGeneratorCli({
  description: "Generate the ACP Effect SDK from the Smithy models",
  convert: () => import("./convert.ts"),
  root: `${import.meta.dirname}/..`,
  unstableOutDir: "src/unstable-services",
  resourceName: ({ file }) => file.replace(/^unstable-/, "").replace(/\.json$/, ""),
  barrelExportName: (resource) => resource.replace(/-(\w)/, (_, letter) => letter.toUpperCase()),
  patchesDir: false,
  spec,
});
