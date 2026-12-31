#!/usr/bin/env -S node --conditions=bun
/**
 * convert — the Agent Client Protocol schemas → Smithy JSON models in
 * .generated-specs, one for each protocol version.
 *
 * ACP publishes a JSON Schema per version. {@link SCHEMAS} lists where each
 * comes from.
 * Each message's params and result are `$defs` that carry `x-method` (the
 * JSON-RPC method) and `x-side` (who handles it: `agent`, `client`, either
 * for `protocol`; `proxy` is a role this SDK does not have). A method with a
 * `<X>Response` def is answered; one without is a notification.
 *
 * This SDK is the client side, so a method is a message of this kind:
 *
 *                 the agent handles it         the client handles it
 *   answered      request       we ask         ask     it asks, we answer
 *   not answered  notification  we tell it     event   it tells us
 *
 * A message is named after its params def without `Request`
 * (`PromptRequest` → `Prompt`), a notification after its method, verb first
 * (`session/cancel` → `CancelSession`), and an event after its method, in the
 * plural (`session/update` → `SessionUpdates`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { convertMessagesToSmithy, type MessageSpec } from "@distilled.cloud/dev/codegen/messages";
import { writeModel } from "@distilled.cloud/dev/codegen/models";
import { finalizeConvert } from "@distilled.cloud/dev/codegen/patches";
import { resolveSpecPath } from "@distilled.cloud/dev/codegen/spec-path";

const root = path.resolve(import.meta.dirname, "..");
const OPEN_TAG_TRAIT = "com.agentclientprotocol#openTag";
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

const mirror = (file: string) => resolveSpecPath(root, `specs/spec-mirror-acp/specs/${file}`);

/** Stable v1 is mirrored; the others are committed (scripts/fetch-specs.ts). */
const SCHEMAS = [
  { version: "v1", file: mirror("schema.json") },
  { version: "v2", file: path.join(root, "specs/v2/schema.json") },
] as const;

const mirrored = readJson(mirror("release.json")).tag;
const committed = readJson(path.join(root, "specs/releases.json")).v1;
if (mirrored !== committed) {
  throw new Error(
    `the mirror's v1 schema is ${mirrored} and specs/v1 is ${committed}: run \`pnpm --filter @distilled.cloud/acp run specs:releases\``,
  );
}

const words = (part: string) =>
  part
    .split("_")
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join("");

const segments = (method: string) => method.split("/").filter((part) => part !== "$");

const pascal = (method: string) => segments(method).map(words).join("");

/** `session/cancel` → `CancelSession`; `auth/status_update` is a noun already. */
const verbFirst = (method: string) =>
  method.includes("_") ? pascal(method) : segments(method).reverse().map(words).join("");

const messagesOf = (schemas: Record<string, any>): MessageSpec[] => {
  const methods = new Map<string, { method: string; side: string; defs: string[] }>();
  for (const [name, def] of Object.entries(schemas)) {
    const { "x-method": method, "x-side": side } = def;
    if (typeof method !== "string" || side === "proxy") continue;
    const key = `${side} ${method}`;
    const defs = methods.get(key)?.defs ?? [];
    methods.set(key, { method, side, defs: [...defs, name] });
  }

  const ref = (def: string) => ({ $ref: `#/$defs/${def}` });
  return [...methods].map(([key, { method, side, defs }]): MessageSpec => {
    const response = defs.find((def) => def.endsWith("Response"));
    const params = defs.filter((def) => def !== response);
    if (params.length !== 1) {
      throw new Error(`${key}: expected one params def, found ${params}`);
    }
    const name = params[0]!;
    const shared = { type: method, description: schemas[name].description, input: ref(name) };
    if (response !== undefined) {
      return {
        ...shared,
        name: name.replace(/Request$/, ""),
        kind: side === "client" ? "ask" : "request",
        output: ref(response),
      };
    }
    return side === "client"
      ? { ...shared, name: `${pascal(method)}s`, kind: "event" }
      : { ...shared, name: verbFirst(method), kind: "notification" };
  });
};

for (const { version, file } of SCHEMAS) {
  const schemas: Record<string, any> = readJson(file).$defs;
  const model = convertMessagesToSmithy(
    { schemas, messages: messagesOf(schemas) },
    { namespace: "com.agentclientprotocol", serviceName: "Acp", constEnums: true },
  );
  model.metadata = { ...model.metadata, acp: { version } };
  // The package root is the stable v1 client, under the name it has always had.
  const name = version === "v1" ? "acp" : `${version}-client`;
  writeModel(path.join(root, `.generated-specs/${name}.json`), model);
}

/**
 * Mark the tag of a union's open arm. ACP ends a union that may grow with an
 * arm for every kind it does not name: `{ type: string, ... }` beside
 * `{ type: "text", ... }`. As a plain string, its tag matches the literals
 * too, and no check of `type` narrows the union.
 */
const markOpenTags = ({ shapes }: { shapes: Record<string, any> }) => {
  const armsOf = (union: any): any[] =>
    Object.values<any>(union.members)
      .map((arm) => shapes[arm.target])
      .flatMap((arm) => (arm?.type === "union" ? armsOf(arm) : (arm?.members ?? [])));
  for (const union of Object.values(shapes)) {
    if (union.type !== "union") continue;
    const arms = armsOf(union);
    for (const arm of arms) {
      for (const [name, member] of Object.entries<any>(arm)) {
        const named = arms.some((other) => shapes[other[name]?.target]?.type === "enum");
        if (named && member.target === "smithy.api#String") {
          member.traits = { ...member.traits, [OPEN_TAG_TRAIT]: {} };
        }
      }
    }
  }
};

await finalizeConvert({
  root,
  patchesFor: () => "",
  // The package root typed these tags `string` before there were other modules.
  transform: (model, resource) => (resource === "acp" ? undefined : markOpenTags(model)),
});
