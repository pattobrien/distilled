#!/usr/bin/env -S node --conditions=bun
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  convertJsonRpcToSmithy,
  JSONRPC_METHOD_TRAIT,
  JSONRPC_TELEMETRY,
  type JsonRpcMethod,
} from "@distilled.cloud/dev/codegen/jsonrpc";
import { clearModels, writeModel } from "@distilled.cloud/dev/codegen/models";
import { pascal } from "@distilled.cloud/dev/codegen/openapi";
import { finalizeConvert } from "@distilled.cloud/dev/codegen/patches";

const NAMESPACE = "dev.herdr";
const PEERS = ["client", "server"] as const;

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, ".generated-specs");
const specsDir = path.join(import.meta.dirname, "specs");

type Json = Readonly<Record<string, unknown>>;

function fail(message: string): never {
  throw new Error(`herdr: ${message}`);
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const objectAt = (value: unknown, at: string): Json => {
  if (!isObject(value)) fail(`${at} is not an object`);
  return value;
};

const objectsAt = (value: unknown, at: string): readonly Json[] => {
  if (!Array.isArray(value) || value.length === 0) fail(`${at} is not a non-empty list`);
  return value.map((item, i) => objectAt(item, `${at}[${i}]`));
};

const stringsAt = (value: unknown, at: string): readonly string[] => {
  if (!Array.isArray(value) || value.length === 0) fail(`${at} is not a non-empty list`);
  return value.map((item, i) => {
    if (typeof item !== "string") fail(`${at}[${i}] is not a string`);
    return item;
  });
};

const property = (schema: Json, name: string, at: string): Json =>
  objectAt(objectAt(schema.properties, `${at}.properties`)[name], `${at}.properties.${name}`);

const constOf = (schema: Json, name: string, at: string): string => {
  const value = property(schema, name, at).const;
  if (typeof value !== "string") fail(`${at}.properties.${name} has no const string`);
  return value;
};

const DEFS = "#/$defs/";
const refTo = (name: string): Json => ({ $ref: `${DEFS}${name}` });

const refName = (schema: Json, at: string): string => {
  const ref = schema.$ref;
  if (typeof ref !== "string" || !ref.startsWith(DEFS)) fail(`${at} is not a $ref`);
  return ref.slice(DEFS.length);
};

const readJson = (file: string): Json =>
  objectAt(JSON.parse(fs.readFileSync(path.join(specsDir, file), "utf8")), file);

const apiSchema = readJson("api-schema.json");
const protocol = apiSchema.protocol;
if (typeof protocol !== "number") fail("api-schema.json has no protocol number");
const documents = objectAt(apiSchema.schemas, "api-schema.json schemas");

const localRefs = (node: unknown, document: string): unknown => {
  if (Array.isArray(node)) return node.map((item) => localRefs(item, document));
  if (!isObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (key !== "$ref") return [key, localRefs(value, document)];
      const prefix = `#/schemas/${document}/$defs/`;
      if (typeof value !== "string" || !value.startsWith(prefix)) {
        fail(`${document}: $ref ${JSON.stringify(value)} leaves the document's $defs`);
      }
      return [key, `${DEFS}${value.slice(prefix.length)}`];
    }),
  );
};

const definitions = new Map<string, Json>();

const define = (name: string, schema: Json): Json => {
  if (definitions.has(name)) fail(`${name} is defined twice`);
  definitions.set(name, schema);
  return refTo(name);
};

const documentAt = (name: string): Json => {
  const document = objectAt(localRefs(documents[name], name), `schemas.${name}`);
  for (const [def, value] of Object.entries(objectAt(document.$defs, `schemas.${name}.$defs`))) {
    const schema = objectAt(value, `schemas.${name}.$defs.${def}`);
    const existing = definitions.get(def);
    if (existing === undefined) definitions.set(def, schema);
    else if (!isDeepStrictEqual(existing, schema)) fail(`two documents define ${def} differently`);
  }
  return document;
};

const definitionAt = (name: string): Json =>
  definitions.get(name) ?? fail(`there is no definition ${name}`);

const request = documentAt("request");
const success = documentAt("success_response");
const event = documentAt("event");
const subscriptionEvent = documentAt("subscription_event");

const eventArm = (kind: string, data: Json): Json => ({
  type: "object",
  properties: { event: { type: "string", const: kind }, data },
  required: ["event", "data"],
});

const envelope = (
  document: Json,
  at: string,
): { readonly name: string; readonly kinds: readonly string[]; readonly data: string } => {
  if (typeof document.title !== "string") fail(`${at} has no title`);
  const kinds = refName(property(document, "event", at), `${at}.event`);
  return {
    name: document.title,
    kinds: stringsAt(definitionAt(kinds).enum, `${kinds}.enum`),
    data: refName(property(document, "data", at), `${at}.data`),
  };
};

const pairEvents = (
  { name, kinds, data }: ReturnType<typeof envelope>,
  arms: ReadonlyMap<string, Json>,
): void => {
  const unpaired = [...arms.keys()].filter((kind) => !kinds.includes(kind));
  if (unpaired.length > 0) fail(`${data} has data for no event kind: ${unpaired.join(", ")}`);
  definitions.set(name, {
    oneOf: kinds.map((kind) =>
      eventArm(kind, arms.get(kind) ?? fail(`${data} has no data for the event ${kind}`)),
    ),
  });
};

const lifecycle = envelope(event, "schemas.event");
pairEvents(
  lifecycle,
  new Map(
    objectsAt(definitionAt(lifecycle.data).oneOf, `${lifecycle.data}.oneOf`).map((arm, i) => {
      const kind = constOf(arm, "type", `${lifecycle.data}.oneOf[${i}]`);
      return [kind, define(`${pascal(kind)}EventData`, arm)];
    }),
  ),
);

const subscription = envelope(subscriptionEvent, "schemas.subscription_event");
const subscriptionData = objectsAt(
  definitionAt(subscription.data).anyOf,
  `${subscription.data}.anyOf`,
).map((arm, i) => refName(arm, `${subscription.data}.anyOf[${i}]`));
pairEvents(
  subscription,
  new Map(
    subscriptionData.map((name) => [
      subscription.kinds.find((kind) => `${pascal(kind)}Event` === name) ??
        fail(`${name} is the data of no subscription event`),
      refTo(name),
    ]),
  ),
);

const EVENTS = "HerdrEvent";
define(EVENTS, { anyOf: [refTo(lifecycle.name), refTo(subscription.name)] });

const resultUnion = refName(property(success, "result", "schemas.success_response"), "result");
const results = new Map(
  objectsAt(definitionAt(resultUnion).oneOf, `${resultUnion}.oneOf`).map((arm, i) => {
    const tag = constOf(arm, "type", `${resultUnion}.oneOf[${i}]`);
    return [tag, refName(define(`${pascal(tag)}Response`, arm), tag)];
  }),
);

const methodResults = objectAt(readJson("method-results.json").methods, "method-results.json");
const usedResults = new Set<string>();

const resultOf = (method: string, name: string): string => {
  const tags = stringsAt(methodResults[method], `method-results.json ${method}`);
  const [first, ...others] = tags.map((tag) => {
    usedResults.add(tag);
    return results.get(tag) ?? fail(`${method}: ${resultUnion} has no ${tag} result`);
  });
  if (first === undefined) fail(`${method} has no result`);
  if (others.length === 0) return first;
  return refName(
    define(`${name}Response`, { anyOf: [first, ...others].map(refTo) }),
    `${method} result`,
  );
};

const hasMembers = (schema: Json): boolean =>
  isObject(schema.properties) && Object.keys(schema.properties).length > 0;

const methods = objectsAt(request.oneOf, "schemas.request.oneOf").map(
  (arm, i): JsonRpcMethod<(typeof PEERS)[number]> & { readonly name: string } => {
    const at = `schemas.request.oneOf[${i}]`;
    const method = constOf(arm, "method", at);
    const name = pascal(method);
    const params = refName(property(arm, "params", at), `${at}.params`);
    return {
      method,
      name,
      kind: "request",
      handledBy: "server",
      ...(hasMembers(definitionAt(params)) ? { params } : {}),
      result: resultOf(method, name),
    };
  },
);

const wireNames = new Set(methods.map(({ method }) => method));
const unknownMethods = Object.keys(methodResults).filter((method) => !wireNames.has(method));
if (unknownMethods.length > 0) {
  fail(`method-results.json lists methods the schema lacks: ${unknownMethods.join(", ")}`);
}
const unusedResults = [...results.keys()].filter((tag) => !usedResults.has(tag));
if (unusedResults.length > 0) fail(`no method returns ${unusedResults.join(", ")}`);

const operationNames = new Set(methods.map(({ name }) => name));
const renamed = new Map(
  [...definitions.keys()]
    .filter((name) => operationNames.has(name))
    .map((name) => [name, `${name}Value`]),
);
for (const name of renamed.values()) {
  if (definitions.has(name) || operationNames.has(name)) fail(`${name} is already defined`);
}
const renameRefs = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(renameRefs);
  if (!isObject(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (key !== "$ref" || typeof value !== "string") return [key, renameRefs(value)];
      const name = value.slice(DEFS.length);
      return [key, `${DEFS}${renamed.get(name) ?? name}`];
    }),
  );
};

clearModels(outDir);
writeModel(
  path.join(outDir, "herdr.json"),
  convertJsonRpcToSmithy({
    namespace: NAMESPACE,
    serviceName: "Herdr",
    version: String(protocol),
    peers: PEERS,
    definitions: Object.fromEntries(
      [...definitions].map(([name, schema]) => [renamed.get(name) ?? name, renameRefs(schema)]),
    ),
    methods,
    roots: [EVENTS],
  }),
);
console.log(`✅ herdr protocol ${protocol}: ${methods.length} methods, ${results.size} results`);

await finalizeConvert({
  root,
  operationNaming: "as-is",
  telemetry: {
    ...JSONRPC_TELEMETRY,
    system: "herdr",
    prefix: "service",
    operation: ({ def }) => ({ method: def.traits[JSONRPC_METHOD_TRAIT] }),
  },
});
