#!/usr/bin/env -S node --conditions=bun
/**
 * convert — the Limrun API's OpenAPI description → a Smithy JSON model in
 * .generated-specs.
 *
 * Limrun publishes no canonical OpenAPI document. Its public description is
 * the endpoint contract the official Go SDK keeps at
 * `testdata/openapi.yaml` (OpenAPI 3.0, YAML), mirrored verbatim at
 * `specs/spec-mirror-limrun/specs/openapi.yaml`. Its operations carry no
 * operationIds or tags, so the whole API is one model and one service
 * module, re-exported at the package root (`Limrun.listIosInstances`).
 *
 * Header parameters are on because instance updates require `If-Match`,
 * and the `ETag` response header is surfaced on instance gets so a caller
 * has the value to send. The access-token host, pagination and sensitive
 * members are patches in `patches/`.
 */
import * as path from "node:path";
import { runOpenApiConvert } from "@distilled.cloud/dev/codegen/openapi-cli";
import { parse as parseYaml } from "yaml";

await runOpenApiConvert({
  root: path.resolve(import.meta.dirname, ".."),
  specs: [
    {
      name: "limrun",
      specPath: "specs/spec-mirror-limrun/specs/openapi.yaml",
    },
  ],
  parse: (text) => parseYaml(text),
  options: {
    namespace: "com.limrun",
    serviceName: "Limrun",
    headerParams: true,
    responseHeaders: ["ETag"],
    // Irregular names, keyed by `METHOD path`; the rest are verbNoun. Names
    // follow the official TypeScript SDK's methods where the path reads
    // otherwise (`assets.getOrCreate` is a PUT upsert by name,
    // `accessTokens.revoke`, `analytics.getInstances`).
    operationNames: {
      "PUT /v1/assets": "putAsset",
      "DELETE /v1/access_tokens/{tokenId}": "revokeAccessToken",
      "GET /v1/analytics/instances": "getInstanceAnalytics",
      "GET /v1/organizations/{organizationId}/ios_snapshots": "listIosSnapshots",
      "GET /v1/organizations/{organizationId}/ios_snapshots/{key}": "getIosSnapshot",
      "DELETE /v1/organizations/{organizationId}/ios_snapshots/{key}": "deleteIosSnapshot",
      "GET /v1/organizations/{organizationId}/xcode_snapshots": "listXcodeSnapshots",
      "GET /v1/organizations/{organizationId}/xcode_snapshots/{key}": "getXcodeSnapshot",
      "DELETE /v1/organizations/{organizationId}/xcode_snapshots/{key}": "deleteXcodeSnapshot",
    },
  },
});
