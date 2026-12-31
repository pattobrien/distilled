#!/usr/bin/env -S node --conditions=bun
/**
 * convert — the Claude Platform (Anthropic) API's OpenAPI description →
 * Smithy JSON models in .generated-specs.
 *
 * Anthropic publishes ONE OpenAPI 3.1 document, the one its Stainless SDKs
 * are generated from (mirrored at `specs/spec-mirror-anthropic/specs/openapi.json`).
 * It has no tags, so operations are bucketed by the first path segment
 * after `/v1` (`/v1/messages/batches` → `messages`).
 *
 * Beta twins: the document keys the beta form of a route as
 * `<path>?beta=true` (`/v1/messages` and `/v1/messages?beta=true` are two
 * path items with different schemas). The query pair only tells the two
 * apart in the document: the official SDKs keep it in an internal
 * `__qualifiers` option and request the bare path, and the API selects a
 * beta by the `anthropic-beta` header. So the literal is dropped and every beta route
 * goes in a `beta_<segment>` module beside its generally available twin, as
 * the official SDKs put them under `client.beta`. A module whose routes are
 * all beta routes is marked `smithy.api#unstable`, so generate writes it to
 * `src/unstable-services` (`@distilled.cloud/anthropic/unstable/<module>`).
 *
 * The `/v1/code/<area>` routes are undocumented, so their description is
 * hand-written (`specs/code.json`). Each area is an unstable `code_<area>`
 * module, and operation ids are used as written. What it marks
 * `x-unverified` is documented as not seen live. A schema marked
 * `x-export: <area>` is exported as a type from that area's module though no
 * operation refers to it: the JSON inside a string field, or the shared error body.
 *
 * The artifacts MCP server's tools are the `artifacts_mcp` module: each is one
 * operation at `POST /api/artifacts/mcp/tools/<name>`, which ArtifactsProtocol
 * sends as a `tools/call`. Its input is the tool's `inputSchema` in the
 * server's `tools/list` (`specs/artifacts-tools.json`). The server declares no
 * results, so those are hand-written from live answers (`specs/artifacts.json`),
 * with the same `x-unverified` marks.
 *
 * Header parameters are modeled (`headerParams`): `anthropic-beta` (an array,
 * sent comma-separated), `anthropic-workspace-id`, `anthropic-user-profile-id`
 * and `anthropic-version`, which overrides the version the protocol sends.
 *
 * Every failure shares the `{ type: "error", error: { type, message } }`
 * envelope, so no per-status error classes are generated
 * (`statusToErrorClass: {}`): AnthropicProtocol dispatches on the status.
 *
 * Operation ids come in three spellings — FastAPI (`list_files_v1_files_get`),
 * snake (`message_batches_list`) and Pascal (`BetaCreateAgent`). The FastAPI
 * route suffix and the `beta` prefix are cut before the verbNoun heuristic
 * runs; {@link OPERATION_NAMES} covers the ids it cannot reorder.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { SERVER_STREAMING_TRAIT, streamsSseEvents } from "@distilled.cloud/dev/codegen/members";
import { clearModels, writeModel } from "@distilled.cloud/dev/codegen/models";
import { convertOpenApiToSmithy } from "@distilled.cloud/dev/codegen/openapi";
import { finalizeConvert } from "@distilled.cloud/dev/codegen/patches";
import { toVerbNoun } from "@distilled.cloud/dev/codegen/rewrite-operation-ids";
import { resolveSpecPath } from "@distilled.cloud/dev/codegen/spec-path";
import { markUnstable } from "@distilled.cloud/dev/codegen/stability";
import { EXPORT_TRAIT } from "./export-trait.ts";

const rootDir = path.resolve(import.meta.dirname, "..");
const outDir = path.join(rootDir, ".generated-specs");

/** Areas of `/v1/code/<area>` that belong to another area's module. */
const CODE_AREA_MODULES: Record<string, string> = {
  channel_model_defaults: "channels",
  "environment-products": "environments",
  github: "environments",
  runners: "environments",
};

const CODE_ROUTE_AREAS: Record<string, string> = {
  "/v1/environment_providers": "environments",
  "/v1/mcp_servers": "mcp_servers",
  "/api/oauth/organizations/{organization_id}/code/repos": "environments",
};

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

/** The query pair the document appends to a beta route's path key. */
const BETA_LITERAL = "beta=true";

/**
 * The query literal of a route that Amazon Bedrock serves (Managed Agents on
 * Bedrock, signed with AWS credentials). This SDK calls api.anthropic.com
 * with an API key, so these routes are left out.
 */
const BEDROCK_LITERAL = "beta=true&bedrock=true";

/**
 * Irregular operation names, keyed by `METHOD route` (a beta twin shares its
 * generally available route, so one entry names both).
 */
const OPERATION_NAMES: Record<string, string> = {
  "POST /v1/messages": "createMessage",
  "POST /v1/messages/count_tokens": "countMessageTokens",
  "POST /v1/messages/batches": "createMessageBatch",
  "GET /v1/messages/batches/{message_batch_id}/results": "getMessageBatchResults",
  "GET /v1/sessions/{session_id}/events": "listSessionEvents",
  "POST /v1/sessions/{session_id}/events": "sendSessionEvents",
  "GET /v1/sessions/{session_id}/resources": "listSessionResources",
  "POST /v1/sessions/{session_id}/resources": "addSessionResource",
  "GET /v1/sessions/{session_id}/resources/{resource_id}": "getSessionResource",
  "POST /v1/sessions/{session_id}/resources/{resource_id}": "updateSessionResource",
  "DELETE /v1/sessions/{session_id}/resources/{resource_id}": "deleteSessionResource",
  "GET /v1/organizations/rate_limits": "getOrganizationRateLimits",
  // Claude Enterprise analytics: `get_users` / `get_skills` / `get_cost_report`
  // would read as (or collide with) the admin operations beside them.
  "GET /v1/organizations/analytics/summaries": "getAnalyticsSummaries",
  "GET /v1/organizations/analytics/users": "getAnalyticsUsers",
  "GET /v1/organizations/analytics/apps/chat/projects": "getAnalyticsChatProjects",
  "GET /v1/organizations/analytics/skills": "getAnalyticsSkills",
  "GET /v1/organizations/analytics/connectors": "getAnalyticsConnectors",
  "GET /v1/organizations/analytics/plugins": "getAnalyticsPlugins",
  "GET /v1/organizations/analytics/artifacts": "getAnalyticsArtifacts",
  "GET /v1/organizations/analytics/user_usage_report": "getAnalyticsUserUsageReport",
  "GET /v1/organizations/analytics/user_cost_report": "getAnalyticsUserCostReport",
  "GET /v1/organizations/analytics/usage_report": "getAnalyticsUsageReport",
  "GET /v1/organizations/analytics/cost_report": "getAnalyticsCostReport",
  "GET /v1/organizations/analytics/usage": "getAnalyticsUsage",
  "GET /v1/organizations/analytics/cost": "getAnalyticsCost",
};

const toPascal = (slug: string): string =>
  slug
    .split("_")
    .filter(Boolean)
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join("");

/**
 * `beta_list_files_v1_files_get` → `list_files`, `BetaCreateAgent` →
 * `CreateAgent`, `message_batches_list` unchanged.
 */
const baseOperationId = (id: string): string =>
  id
    .replace(/^beta_/, "")
    .replace(/^Beta(?=[A-Z])/, "")
    .replace(/_v1_\w*_(get|post|put|patch|delete)$/, "");

const operationName = (id: string, route: string, method: string): string =>
  OPERATION_NAMES[`${method.toUpperCase()} ${route}`] ?? toVerbNoun(baseOperationId(id));

// ---- 1. Read the specs -----------------------------------------------------
const readSpec = (file: string): any => {
  const specPath = resolveSpecPath(rootDir, `specs/${file}`);
  if (!fs.existsSync(specPath)) {
    throw new Error(
      `${specPath} not found — run \`pnpm specs:local anthropic\` (or specs:fetch) first`,
    );
  }
  return JSON.parse(fs.readFileSync(specPath, "utf-8"));
};

/** Say so in the description of everything marked `x-unverified`. */
function documentUnverified(node: any): any {
  if (Array.isArray(node)) return node.map(documentUnverified);
  if (typeof node !== "object" || node === null) return node;
  const copy = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, documentUnverified(value)]),
  );
  if (node["x-unverified"] !== true) return copy;
  return { ...copy, description: [node.description, "Not seen live."].filter(Boolean).join(" ") };
}

const fullSpec = readSpec("spec-mirror-anthropic/specs/openapi.json");
const codeSpec = documentUnverified(readSpec("code.json"));
const artifactsSpec = documentUnverified(readSpec("artifacts.json"));

/** Resolve `$ref`s against the components of `spec`. */
function deref(spec: any, node: any): any {
  let current = node;
  while (typeof current?.$ref === "string" && current.$ref.startsWith("#/components/")) {
    const [kind, name] = current.$ref.slice("#/components/".length).split("/");
    current = spec.components?.[kind]?.[name];
  }
  return current;
}

// ---- 2. Bucket paths by area -----------------------------------------------
interface Bucket {
  readonly spec: any;
  readonly paths: Record<string, Record<string, unknown>>;
  /** Whether every path is a `?beta=true` route or a `/v1/code` route. */
  unstable: boolean;
}
const buckets = new Map<string, Bucket>();
const addPath = (
  spec: any,
  slug: string,
  route: string,
  pathItem: Record<string, unknown>,
  unstable: boolean,
): void => {
  const bucket = buckets.get(slug) ?? { spec, paths: {}, unstable: true };
  buckets.set(slug, bucket);
  if (bucket.paths[route]) throw new Error(`${route} appears twice in ${slug}`);
  bucket.paths[route] = pathItem;
  bucket.unstable &&= unstable;
};
for (const [pathKey, pathItem] of Object.entries<Record<string, unknown>>(fullSpec.paths)) {
  const [route, literal] = pathKey.split("?") as [string, string | undefined];
  if (literal === BEDROCK_LITERAL) continue;
  if (literal !== undefined && literal !== BETA_LITERAL) {
    throw new Error(`${pathKey}: unknown query literal \`${literal}\` in a path key`);
  }
  const segment = /^\/v1\/([^/]+)/.exec(route)?.[1];
  if (segment === undefined) throw new Error(`${pathKey}: not under /v1/<area>`);
  const slug = `${literal === undefined ? "" : "beta_"}${segment}`;
  addPath(fullSpec, slug, route, pathItem, literal === BETA_LITERAL);
}
const codeAreaOf = (route: string): string => {
  const area = /^\/v1\/code\/([^/:]+)/.exec(route)?.[1];
  if (area !== undefined) return CODE_AREA_MODULES[area] ?? area;
  const prefix = Object.keys(CODE_ROUTE_AREAS).find(
    (known) => route === known || route.startsWith(`${known}/`),
  );
  if (prefix === undefined) throw new Error(`${route}: in no area of specs/code.json`);
  return CODE_ROUTE_AREAS[prefix]!;
};
for (const [route, pathItem] of Object.entries<Record<string, unknown>>(codeSpec.paths)) {
  addPath(codeSpec, `code_${codeAreaOf(route)}`, route, pathItem, true);
}

const artifactTools = new Map<string, any>(
  readSpec("artifacts-tools.json").tools.map((tool: any) => [tool.name, tool]),
);
for (const [route, pathItem] of Object.entries<any>(artifactsSpec.paths)) {
  const name = /\/tools\/([^/]+)$/.exec(route)?.[1];
  if (name !== undefined) {
    const schema = artifactTools.get(name)?.inputSchema;
    if (schema === undefined) throw new Error(`${route}: no such tool in artifacts-tools.json`);
    pathItem.post.requestBody = { required: true, content: { "application/json": { schema } } };
  }
  addPath(artifactsSpec, "artifacts_mcp", route, pathItem, true);
}

// ---- 3. Pagination ---------------------------------------------------------
/**
 * The `smithy.api#paginated` trait for one operation, or undefined when it
 * does not page. Anthropic lists page one of two ways, both read off the
 * OpenAPI operation:
 *
 *   • by id (models, message batches): `?after_id=&limit=` in,
 *     `{ data, has_more, first_id, last_id }` out — relay mode, following
 *     `last_id` while `has_more` is true; the `/v1/environment_providers`
 *     list names its items `environments`;
 *   • by page token (files, skills, managed agents, admin lists):
 *     `?page=&limit=` in, `{ data, next_page }` out, with a null
 *     `next_page` on the last page — cursor mode.
 *
 * The `/v1/code` lists take `cursor` and `limit`, in the query or in the JSON
 * body, and answer `next_cursor` or `cursor`, absent, null or blank on the last
 * page — cursor mode. A page with no items may still carry one.
 */
const paginationFor = (spec: any, op: any): Record<string, string> | undefined => {
  const body = deref(spec, op.requestBody?.content?.["application/json"]?.schema);
  const input = new Set([
    ...(op.parameters ?? [])
      .map((p: any) => deref(spec, p))
      .filter((p: any) => p?.in === "query")
      .map((p: any) => p.name),
    ...Object.keys(body?.properties ?? {}),
  ]);
  const props = deref(
    spec,
    op.responses?.["200"]?.content?.["application/json"]?.schema,
  )?.properties;
  if (!props || typeof props !== "object") return undefined;
  const lists = Object.keys(props).filter((name) => deref(spec, props[name])?.type === "array");
  const items = lists.includes("data") ? "data" : lists.length === 1 ? lists[0] : undefined;
  const pageSize: Record<string, string> = input.has("limit") ? { pageSize: "limit" } : {};
  const nextCursor = ["next_cursor", "cursor"].find((name) => name in props);
  if (input.has("cursor") && nextCursor !== undefined) {
    if (items === undefined) {
      throw new Error(`${op.operationId}: no single list to page through (${lists.join(", ")})`);
    }
    return {
      mode: "cursor",
      inputToken: "cursor",
      outputToken: nextCursor,
      items,
      ...pageSize,
    };
  }
  if (items === undefined) return undefined;
  if (input.has("after_id") && "last_id" in props && "has_more" in props) {
    return {
      mode: "relay",
      inputToken: "after_id",
      outputToken: "last_id",
      hasNextPage: "has_more",
      items,
      ...pageSize,
    };
  }
  if (input.has("page") && "next_page" in props) {
    return {
      mode: "cursor",
      inputToken: "page",
      outputToken: "next_page",
      items,
      ...pageSize,
    };
  }
  return undefined;
};

// ---- 4. Exported schemas ----------------------------------------------------
const EXPORT_ROUTE = "/__exports/";

const exportsBySlug = new Map<string, string[]>();
for (const [name, schema] of Object.entries<any>(codeSpec.components.schemas)) {
  const area = schema["x-export"];
  if (area === undefined) continue;
  const slug = `code_${area}`;
  if (!buckets.has(slug)) throw new Error(`${name}: x-export names no area (${area})`);
  exportsBySlug.set(slug, [...(exportsBySlug.get(slug) ?? []), name]);
}

/** One operation per schema that answers with it, so the converter reaches it. */
const exportPaths = (names: ReadonlyArray<string>): Record<string, unknown> =>
  Object.fromEntries(
    names.map((name) => [
      `${EXPORT_ROUTE}${name}`,
      {
        get: {
          operationId: `export${name}`,
          responses: {
            "200": {
              description: name,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { value: { $ref: `#/components/schemas/${name}` } },
                  },
                },
              },
            },
          },
        },
      },
    ]),
  );

/** Drop the operations of {@link exportPaths} and tag the schemas they answered with. */
const tagExports = (model: any): void => {
  const exported = Object.entries<any>(model.shapes).filter(([, shape]) =>
    shape.traits?.["smithy.api#http"]?.uri.startsWith(EXPORT_ROUTE),
  );
  const dropped = new Set(exported.map(([id]) => id));
  for (const [id, { input, output }] of exported) {
    const { target } = model.shapes[output.target].members.value;
    model.shapes[target].traits = { ...model.shapes[target].traits, [EXPORT_TRAIT]: {} };
    for (const unused of [id, input?.target, output.target]) delete model.shapes[unused];
  }
  for (const shape of Object.values<any>(model.shapes)) {
    if (shape.type !== "service") continue;
    shape.operations = shape.operations.filter((op: any) => !dropped.has(op.target));
  }
};

// ---- 5. Convert each bucket ------------------------------------------------
clearModels(outDir);

let written = 0;
let totalOps = 0;
let totalPaginated = 0;
for (const slug of [...buckets.keys()].sort()) {
  const { spec, paths, unstable } = buckets.get(slug)!;
  const isCode = spec === codeSpec;
  const model = convertOpenApiToSmithy(
    { ...spec, paths: { ...paths, ...exportPaths(exportsBySlug.get(slug) ?? []) } },
    {
      deferNaming: true,
      namespace: `com.anthropic.${slug}`,
      serviceName: toPascal(slug),
      headerParams: true,
      binaryTypes: true,
      // Every failure is the shared error envelope — see the module docblock
      // and src/errors.ts.
      statusToErrorClass: {},
      serverStreaming: isCode,
      operationNames: (id, ctx) =>
        spec === fullSpec ? operationName(id, ctx.path, ctx.method) : id,
    },
  );

  tagExports(model);

  const operations = Object.entries<any>(model.shapes).filter(([, s]) => s.type === "operation");
  if (operations.length === 0) throw new Error(`${slug}: no operations converted`);
  for (const [id, { traits }] of operations) {
    if (traits?.[SERVER_STREAMING_TRAIT] !== undefined && !streamsSseEvents(traits)) {
      throw new Error(`${id}: describe each streamed event as \`{ event, data, id? }\``);
    }
  }

  const byRoute = new Map<string, Record<string, string>>();
  for (const [route, pathItem] of Object.entries<any>(paths)) {
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      // Deprecated operations are not converted (`skipDeprecated`).
      if (!op || op.deprecated === true) continue;
      const trait = paginationFor(spec, op);
      if (trait) byRoute.set(`${method.toUpperCase()} ${route}`, trait);
    }
  }
  let paginated = 0;
  for (const [, shape] of operations) {
    const http = shape.traits?.["smithy.api#http"];
    if (!http) continue;
    const trait = byRoute.get(`${http.method} ${http.uri}`);
    if (!trait) {
      // The converter's own cursor detection fires on `next_page`; the
      // trait stamped here is the only one kept.
      delete shape.traits["smithy.api#paginated"];
      continue;
    }
    shape.traits["smithy.api#paginated"] = trait;
    paginated++;
  }
  // A miss means an http uri no longer round-trips to its OpenAPI path and
  // the operation would silently lose `.pages()`.
  if (paginated !== byRoute.size) {
    throw new Error(
      `${slug}: ${byRoute.size} paginated route(s) detected but ${paginated} stamped — ` +
        `an operation's http uri no longer matches its OpenAPI path`,
    );
  }

  // A module of beta routes only is the API's beta surface (`client.beta`
  // in the official SDKs), and `/v1/code` is undocumented: both go to
  // `unstable/`.
  if (unstable) markUnstable(model);
  writeModel(path.join(outDir, `${slug}.json`), model);
  written++;
  totalOps += operations.length;
  totalPaginated += paginated;
}

console.log(
  `✅ ${written} Smithy models (${totalOps} operations, ${totalPaginated} paginated) → ${outDir}`,
);

await finalizeConvert({ root: rootDir, operationNaming: "as-is" });
