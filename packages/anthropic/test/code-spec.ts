import { readFileSync } from "node:fs";
import * as JsonSchema from "effect/JsonSchema";
import * as Schema from "effect/Schema";
import * as SchemaRepresentation from "effect/SchemaRepresentation";

export interface Parameter {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly schema: JsonSchema.JsonSchema;
}

interface Content {
  readonly content?: Record<string, { readonly schema: JsonSchema.JsonSchema }>;
}

export interface Operation {
  readonly operationId: string;
  readonly parameters?: ReadonlyArray<Parameter | { readonly $ref: string }>;
  readonly requestBody?: Content;
  readonly responses: Record<string, Content>;
}

export interface Spec {
  readonly paths: Record<string, Record<string, Operation>>;
  readonly components: {
    readonly parameters?: Record<string, Parameter>;
    readonly schemas: Record<string, JsonSchema.JsonSchema>;
  };
}

const spec: Spec = JSON.parse(readFileSync(new URL("../specs/code.json", import.meta.url), "utf8"));

const operations = Object.entries(spec.paths).flatMap(([route, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    route,
    method: method.toUpperCase(),
    operation,
  })),
);

export type Endpoint = (typeof operations)[number];

export const operationIds = operations.map(({ operation }) => operation.operationId);

export const endpointOf = (method: string, route: string): Endpoint => {
  const found = operations.find((o) => o.method === method && o.route === route);
  if (found === undefined) throw new Error(`${method} ${route} is not in specs/code.json`);
  return found;
};

export const endpointNamed = (operationId: string): Endpoint => {
  const found = operations.find(({ operation }) => operation.operationId === operationId);
  if (found === undefined) throw new Error(`${operationId} is not in specs/code.json`);
  return found;
};

export const parametersOf = (operation: Operation): ReadonlyArray<Parameter> =>
  (operation.parameters ?? []).map((parameter) => {
    if (!("$ref" in parameter)) return parameter;
    const shared = spec.components.parameters?.[parameter.$ref.split("/").at(-1) ?? ""];
    if (shared === undefined) throw new Error(`${parameter.$ref} is not in specs/code.json`);
    return shared;
  });

export const resolve = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  if (typeof schema.$ref !== "string") return schema;
  const target = spec.components.schemas[schema.$ref.replace("#/components/schemas/", "")];
  if (target === undefined) throw new Error(`${schema.$ref} is not in specs/code.json`);
  return resolve(target);
};

const noneOf = (words: ReadonlyArray<string>) => `^(?!(?:${words.join("|")})$)`;

const importable = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  const { not, ...rest } = schema;
  const { enum: names, required } = Object(not);
  return {
    ...(not === undefined ? schema : rest),
    ...(names && { pattern: noneOf(names) }),
    ...(required && { propertyNames: { pattern: noneOf(required) } }),
    ...(schema.properties !== undefined &&
      schema.additionalProperties === undefined && { additionalProperties: false }),
  };
};

export const mismatchIn = (
  schemas: Spec["components"]["schemas"],
  schema: JsonSchema.JsonSchema,
  value: unknown,
): string | undefined => {
  const document = JsonSchema.fromSchemaOpenApi3_1({ ...schema, $defs: schemas });
  const decoder = SchemaRepresentation.fromJsonSchemaDocument(document, {
    onEnter: importable,
    patterns: "apply",
  });
  const result = Schema.decodeUnknownResult(Schema.toType(decoder), {
    onExcessProperty: "error",
    errors: "all",
  })(value);
  return result._tag === "Failure" ? String(result.failure) : undefined;
};

export const mismatch = (schema: JsonSchema.JsonSchema, value: unknown): string | undefined =>
  mismatchIn(spec.components.schemas, schema, value);
