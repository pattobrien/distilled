#!/usr/bin/env -S node --conditions=bun
/**
 * convert — the Limrun API's OpenAPI document → Smithy JSON models in
 * .generated-specs.
 *
 * Limrun hosts the document at https://limrun.com/openapi.json (OpenAPI 3.0),
 * mirrored at `specs/spec-mirror-limrun/specs/openapi.json`. The whole API is
 * one model and one service module, re-exported at the package root
 * (`Limrun.listIosInstances`).
 *
 * Header parameters are on because instance updates require `If-Match`,
 * and the `ETag` response header is surfaced on instance gets so a caller
 * has the value to send. Access tokens are on the token service, the document's
 * `sts` server. Pagination and sensitive members are patches in
 * `patches/limrun/`.
 *
 * The macOS guest API (exec and files inside a running macOS instance, at
 * the instance's `status.apiUrl`) has no published description. It is
 * described by hand in `manual-specs/macos.openapi.json` and converted to its
 * own model and module (`macos`); its typed errors and binary upload body are
 * patches in `patches/macos/`.
 *
 * `POST /v1/access_tokens` is two requests: JSON with a Limrun credential, and
 * the form-encoded workload-identity exchange, which sends none. The converter
 * reads one body per operation, so the document is converted a second time
 * with only its form-encoded bodies, as the `sts` model and module.
 *
 * The messages of a macOS instance's signaling and tunnel WebSockets are
 * listed in `manual-specs/<name>.messages.json` and become a model each, with
 * its patches in `patches/<name>/`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { convertMessagesToSmithy } from "@distilled.cloud/dev/codegen/messages";
import { writeModel } from "@distilled.cloud/dev/codegen/models";
import { runOpenApiConvert } from "@distilled.cloud/dev/codegen/openapi-cli";
import { finalizeConvert } from "@distilled.cloud/dev/codegen/patches";

const root = path.resolve(import.meta.dirname, "..");

const SPEC = "specs/spec-mirror-limrun/specs/openapi.json";

const FORM_ENCODED = "application/x-www-form-urlencoded";

/** Leaves only the operations that take a form-encoded body, with that body. */
const keepFormEncodedBodies = (spec: any): void => {
  for (const pathItem of Object.values<any>(spec.paths)) {
    for (const [method, operation] of Object.entries<any>(pathItem)) {
      const form = operation?.requestBody?.content?.[FORM_ENCODED];
      if (form) operation.requestBody.content = { [FORM_ENCODED]: form };
      else if (operation?.responses) delete pathItem[method];
    }
  }
};

// Names this SDK had before the document gave its operations ids.
const operationNames: Readonly<Record<string, string>> = {
  getAnalyticsInstances: "getInstanceAnalytics",
  listBazelInstanceBuildLogs: "listXcodeInstanceBazelBuildLogs",
  updateXcodeInstanceCache: "putXcodeInstanceCache",
};

await runOpenApiConvert({
  root,
  specs: [
    {
      name: "limrun",
      specPath: SPEC,
    },
    {
      name: "macos",
      specPath: path.join(root, "manual-specs/macos.openapi.json"),
      options: {
        namespace: "com.limrun.macos",
        serviceName: "LimrunMacos",
        headerParams: false,
        binaryTypes: true,
        // Guest errors share one status across causes (404 for a missing
        // execution, file, or instance); `patches/macos/` types each.
        statusToErrorClass: {},
        operationNames: {},
      },
    },
    {
      name: "sts",
      specPath: SPEC,
      preprocess: keepFormEncodedBodies,
      options: {
        namespace: "com.limrun.sts",
        serviceName: "LimrunSts",
        statusToErrorClass: {},
        operationNames: { createAccessToken: "exchangeToken" },
      },
    },
  ],
  options: {
    namespace: "com.limrun",
    serviceName: "Limrun",
    headerParams: true,
    responseHeaders: ["ETag"],
    servers: { "https://sts.limrun.com": "sts" },
    // `listAndroidInstancesV1` → `listAndroidInstances`,
    // `rotateOrganizationTunnelToken` → `rotateTunnelToken`,
    // `getIOSInstance` → `getIosInstance`.
    operationNames: (operationId) =>
      operationNames[operationId] ??
      operationId
        .replace(/V\d+$/, "")
        .replace(/^([a-z]+)Organization(?=[A-Z])/, "$1")
        .replace("IOS", "Ios")
        .replace("MacOS", "Macos"),
  },
});

const MESSAGES = {
  signaling: { namespace: "com.limrun.signaling", serviceName: "LimrunSignaling" },
  tunnel: { namespace: "com.limrun.tunnel", serviceName: "LimrunTunnel" },
} as const;

for (const [name, options] of Object.entries(MESSAGES)) {
  const document = fs.readFileSync(path.join(root, `manual-specs/${name}.messages.json`), "utf8");
  writeModel(
    path.join(root, `.generated-specs/${name}.json`),
    convertMessagesToSmithy(JSON.parse(document), options),
  );
}
await finalizeConvert({ root, include: (resource) => resource in MESSAGES });
