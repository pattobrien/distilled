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
import { resolveSpecPath } from "@distilled.cloud/dev/codegen/spec-path";
import { blockEvents, parseControlEvents, type JsonSchemaObject } from "./events.ts";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, ".generated-specs");

const PEERS = ["client", "server"] as const;
type Peer = (typeof PEERS)[number];

type Schema = Readonly<Record<string, unknown>>;

const isRecord = (v: unknown): v is Schema =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function fail(message: string): never {
  throw new Error(`rex: ${message}`);
}

const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions",
]);
const SCHEMA_LIST_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_KEYS = new Set([
  "items",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
]);

const mapSubschemas = (node: Schema, f: (sub: unknown) => unknown): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(node).map(([k, v]) => {
      if (SCHEMA_MAP_KEYS.has(k) && isRecord(v)) {
        return [k, Object.fromEntries(Object.entries(v).map(([p, sub]) => [p, f(sub)]))];
      }
      if ((SCHEMA_LIST_KEYS.has(k) || SCHEMA_KEYS.has(k)) && Array.isArray(v)) {
        return [k, v.map(f)];
      }
      if (SCHEMA_KEYS.has(k)) return [k, f(v)];
      return [k, v];
    }),
  );

const definitionRef = (name: string): string => `#/$defs/${name}`;

const anchorsOf = (document: Schema, at: string): ReadonlySet<string> => {
  const anchors = new Set<string>();
  const visit = (node: unknown): unknown => {
    if (!isRecord(node)) return node;
    if ("$anchor" in node) {
      if (typeof node.$anchor !== "string" || node.$anchor === "") {
        fail(`${at}: $anchor ${JSON.stringify(node.$anchor)} is not a name`);
      }
      anchors.add(node.$anchor);
    }
    return mapSubschemas(node, visit);
  };
  visit(document);
  return anchors;
};

class Definitions {
  readonly #entries = new Map<string, { readonly schema: Schema; readonly from: string }>();

  add(name: string, schema: Schema, from: string): void {
    const existing = this.#entries.get(name);
    if (existing === undefined) {
      this.#entries.set(name, { schema, from });
      return;
    }
    if (!isDeepStrictEqual(existing.schema, schema)) {
      fail(`${from} and ${existing.from} both define ${name}, differently`);
    }
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  toRecord(): Readonly<Record<string, Schema>> {
    return Object.fromEntries([...this.#entries].map(([name, { schema }]) => [name, schema]));
  }
}

const ANCHOR_REF = /^#([A-Za-z_][-A-Za-z0-9._]*)$/;

const hoistAnchors = (document: Schema, at: string, definitions: Definitions): Schema => {
  const anchors = anchorsOf(document, at);
  const nameOf = (anchor: string): string => {
    if (!anchors.has(anchor)) fail(`${at}: $ref #${anchor} names no $anchor of this schema`);
    return pascal(anchor);
  };
  const rewrite = (node: unknown): unknown => {
    if (!isRecord(node)) return node;
    const out = mapSubschemas(node, rewrite);
    if ("$ref" in out) {
      const anchor = typeof out.$ref === "string" ? ANCHOR_REF.exec(out.$ref)?.[1] : undefined;
      if (anchor === undefined) {
        fail(
          `${at}: $ref ${JSON.stringify(out.$ref)} is not a reference to an $anchor of this schema`,
        );
      }
      out.$ref = definitionRef(nameOf(anchor));
    }
    const { $anchor: anchor, ...body } = out;
    if (typeof anchor !== "string") return out;
    const name = nameOf(anchor);
    definitions.add(name, body, `${at} (#${anchor})`);
    return { $ref: definitionRef(name) };
  };
  const hoisted = rewrite(document);
  if (!isRecord(hoisted)) fail(`${at}: the schema is not an object`);
  return hoisted;
};

const readJson = (file: string): Schema => {
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(value)) fail(`${file} is not a JSON object`);
  return value;
};

const stringOf = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") fail(`${what} is not a non-empty string`);
  return value;
};

const schemaOf = (value: unknown, what: string): Schema | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail(`${what} is not a JSON Schema object`);
  return value;
};

const listOf = (value: unknown, what: string): readonly Schema[] => {
  if (!Array.isArray(value)) fail(`${what} is not a list`);
  return value.map((entry, i) => {
    if (!isRecord(entry)) fail(`${what}[${i}] is not an object`);
    return entry;
  });
};

const wireOf = (entry: Schema, what: string): string => {
  const invoke = entry.invoke;
  if (!isRecord(invoke) || Object.keys(invoke).join() !== "method") {
    fail(`${what}: invoke ${JSON.stringify(invoke)} is not {method}, the only form this SDK sends`);
  }
  return stringOf(invoke.method, `${what}.invoke.method`);
};

const docOf = (entry: Schema, what: string): string => {
  const description = stringOf(entry.description, `${what}.description`);
  const notes: unknown = entry.validation_notes ?? [];
  if (!Array.isArray(notes)) fail(`${what}.validation_notes is not a list`);
  return [description, ...notes.map((n, i) => stringOf(n, `${what}.validation_notes[${i}]`))].join(
    "\n\n",
  );
};

interface Operation {
  readonly wire: string;
  readonly name: string;
  readonly input: Schema | undefined;
  readonly output: Schema | undefined;
  readonly doc: string;
}

interface Model {
  readonly file: string;
  readonly namespace: string;
  readonly source: string;
  readonly operations: Operation[];
}

const ANY_VALUE: Schema = {};
const EMPTY_OBJECT: Schema = { type: "object", additionalProperties: false };

const ANNOTATIONS = new Set(["title", "description", "examples", "default"]);

const admitsOnlyEmptyObject = (s: Schema): boolean =>
  s.type === "object" &&
  s.additionalProperties === false &&
  (s.properties === undefined ||
    (isRecord(s.properties) && Object.keys(s.properties).length === 0)) &&
  (s.required === undefined || (Array.isArray(s.required) && s.required.length === 0)) &&
  Object.keys(s).every(
    (k) =>
      ANNOTATIONS.has(k) || ["type", "additionalProperties", "properties", "required"].includes(k),
  );

const fieldsOf = (s: Schema | undefined): Schema | undefined =>
  s === undefined || admitsOnlyEmptyObject(s) ? undefined : s;

const moduleName = (segment: string): string => {
  if (!/^[a-z][a-z0-9_]*$/.test(segment)) fail(`${segment} is not a module name`);
  return segment.replace(/_/g, "-");
};

const operationName = (segments: readonly string[], wire: string): string => {
  const name = pascal(segments.join("_"));
  if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) {
    fail(`${wire}: operation name ${name} is not an identifier`);
  }
  return name;
};

const hasRequired = (s: { readonly required?: unknown }): boolean =>
  Array.isArray(s.required) && s.required.length > 0;

const blockInput = (args: Schema | undefined): Schema => ({
  type: "object",
  properties: {
    session_id: { type: "string" },
    block_id: { type: "string" },
    ...(args !== undefined ? { args } : {}),
  },
  required: [
    "session_id",
    "block_id",
    ...(args !== undefined && hasRequired(args) ? ["args"] : []),
  ],
  additionalProperties: false,
});

const help = readJson(resolveSpecPath(root, "specs/spec-mirror-rex/specs/help.json"));
const llms = fs.readFileSync(resolveSpecPath(root, "specs/spec-mirror-rex/specs/llms.txt"), "utf8");
const revisions = [
  ...new Set([...llms.matchAll(/describes API revision (\d+)\./g)].map((m) => m[1])),
];
const apiRevision = revisions[0];
if (revisions.length !== 1 || apiRevision === undefined) {
  fail(`llms.txt describes API revisions [${revisions.join(", ")}], expected one`);
}

const models = new Map<string, Model>();
const modelFor = (file: string, namespace: string, source: string): Model => {
  const existing = models.get(file);
  if (existing !== undefined) {
    if (existing.source !== source) {
      fail(`${source} and ${existing.source} would both be the ${file} module`);
    }
    return existing;
  }
  const model: Model = { file, namespace, source, operations: [] };
  models.set(file, model);
  return model;
};

const methods = listOf(help.methods, "help.json methods");
if (methods.length === 0) fail("help.json has no methods");
for (const [i, entry] of methods.entries()) {
  const wire = wireOf(entry, `methods[${i}]`);
  if (entry.name !== wire) {
    fail(`methods[${i}]: name ${String(entry.name)} differs from invoke.method ${wire}`);
  }
  const [head, ...rest] = wire.split(".");
  if (head === undefined || rest.length === 0) fail(`${wire} has no namespace segment`);
  modelFor(
    moduleName(head),
    `com.superlogical.rex.${head}`,
    `method namespace ${head}`,
  ).operations.push({
    wire,
    name: operationName(rest, wire),
    input: fieldsOf(schemaOf(entry.input_schema, `${wire}.input_schema`)),
    output: fieldsOf(schemaOf(entry.output_schema, `${wire}.output_schema`) ?? ANY_VALUE),
    doc: docOf(entry, wire),
  });
}

let blockMethods = 0;
for (const [i, type] of listOf(help.block_types, "help.json block_types").entries()) {
  const creator = stringOf(type.creator, `block_types[${i}].creator`);
  const last = creator.slice(creator.lastIndexOf(".") + 1);
  const model = modelFor(moduleName(last), creator, `block creator ${creator}`);
  for (const [j, entry] of listOf(type.methods, `${creator} methods`).entries()) {
    const name = stringOf(entry.name, `${creator} methods[${j}].name`);
    const wire = wireOf(entry, `${creator}.${name}`);
    if (wire !== `${creator}.${name}`) fail(`${creator}.${name}: invoke.method is ${wire}`);
    model.operations.push({
      wire,
      name: operationName([name], wire),
      input: blockInput(fieldsOf(schemaOf(entry.args_schema, `${wire}.args_schema`))),
      output: fieldsOf(schemaOf(entry.output_schema, `${wire}.output_schema`) ?? ANY_VALUE),
      doc: docOf(entry, wire),
    });
    blockMethods++;
  }
}

clearModels(outDir);

let total = 0;
for (const model of [...models.values()].sort((a, b) => a.file.localeCompare(b.file))) {
  const definitions = new Definitions();
  const rpcMethods: JsonRpcMethod<Peer>[] = [];
  const names = new Map<string, string>();
  for (const op of model.operations) {
    const clash = names.get(op.name);
    if (clash !== undefined) fail(`${op.wire} and ${clash} are both ${model.file} ${op.name}`);
    names.set(op.name, op.wire);
    const define = (suffix: "Request" | "Response", schema: Schema): string => {
      const name = `${op.name}${suffix}`;
      if (definitions.has(name)) fail(`${op.wire}: ${model.file} already defines ${name}`);
      definitions.add(name, schema, op.wire);
      return name;
    };
    const input =
      op.input === undefined ? undefined : hoistAnchors(op.input, `${op.wire} input`, definitions);
    const output =
      op.output === undefined
        ? EMPTY_OBJECT
        : hoistAnchors(op.output, `${op.wire} output`, definitions);
    rpcMethods.push({
      method: op.wire,
      kind: "request",
      handledBy: "server",
      ...(input !== undefined ? { params: define("Request", input) } : {}),
      result: define("Response", output),
      name: op.name,
    });
  }

  const smithy = convertJsonRpcToSmithy<Peer>({
    namespace: model.namespace,
    serviceName: pascal(model.file),
    version: apiRevision,
    peers: PEERS,
    definitions: definitions.toRecord(),
    methods: rpcMethods,
  });
  const byWire = new Map(model.operations.map((op) => [op.wire, op]));
  for (const [id, shape] of Object.entries(smithy.shapes)) {
    if (shape.type !== "operation") continue;
    const op = byWire.get(shape.traits?.[JSONRPC_METHOD_TRAIT]);
    if (op === undefined) fail(`${id} has no wire method of the ${model.file} model`);
    shape.traits = { ...shape.traits, "smithy.api#documentation": op.doc };
  }
  writeModel(path.join(outDir, `${model.file}.json`), smithy);
  total += rpcMethods.length;
  console.log(`✅ rex ${model.file}: ${rpcMethods.length} methods (${model.source})`);
}

const SESSION_ENVELOPE = "session_event";
const BLOCK_ENVELOPE = "block_event";
const EVENTS_MODULE = "events";
const EVENTS_ROOT = "RexEvent";
const SESSION_EVENTS = "RexSessionEvent";
const BLOCK_EVENTS = "RexBlockEvent";
const CREATOR_TAG = "creator_name";
const EVENT_TAG = "name";

const schemaOfEvent = (s: JsonSchemaObject): Schema => ({ ...s });

const definitionsRef = (name: string): Schema => ({ $ref: definitionRef(name) });

const tag = (value: string): Schema => ({ type: "string", const: value });

const tagged = (discriminator: string, value: string): Schema => ({
  type: "object",
  properties: { [discriminator]: tag(value) },
  required: [discriminator],
});

const openArm = (
  discriminator: string,
  known: readonly string[],
  properties: Readonly<Record<string, Schema>>,
  required: readonly string[],
): Schema => ({
  title: "other",
  type: "object",
  properties: { ...properties, [discriminator]: { type: "string" } },
  required: [...required],
  not: { anyOf: known.map((value) => tagged(discriminator, value)) },
  additionalProperties: true,
});

const eventsModel = (): void => {
  if (models.has(EVENTS_MODULE)) fail(`a method namespace is already the ${EVENTS_MODULE} module`);
  const control = parseControlEvents(llms);
  const blocks = blockEvents(
    readJson(resolveSpecPath(root, "specs/spec-mirror-rex/specs/block-creators.json")),
  );
  const definitions = new Definitions();
  const define = (name: string, schema: Schema): Schema => {
    if (definitions.has(name)) fail(`two events would both be the ${name} definition`);
    definitions.add(name, schema, name);
    return definitionsRef(name);
  };
  const eventArm = (
    name: string,
    description: string | undefined,
    payload: Schema,
    payloadRequired: boolean,
  ): Schema =>
    define(pascal(name), {
      type: "object",
      ...(description !== undefined ? { description } : {}),
      properties: { type: tag(name), payload },
      required: payloadRequired ? ["type", "payload"] : ["type"],
    });

  const envelope = control.find((e) => e.name === BLOCK_ENVELOPE && e.scope === "session");
  if (envelope === undefined) fail(`llms.txt lists no session event ${BLOCK_ENVELOPE}`);
  const fields = envelope.payload.properties ?? {};
  const field = (name: string): Schema => {
    const f = fields[name];
    if (f === undefined) fail(`${BLOCK_ENVELOPE} has no ${name} field`);
    return schemaOfEvent(f);
  };
  const blockId = field("block_id");
  const creatorName = field(CREATOR_TAG);
  const eventName = field(EVENT_TAG);
  const anyPayload = field("payload");
  const envelopeRequired = envelope.payload.required ?? [];
  const withTags = (required: readonly string[], ...tags: readonly string[]): string[] => [
    ...new Set([...required, ...tags]),
  ];

  const creators = [...new Set(blocks.map((e) => e.creator))].sort();
  const creatorArms = creators.map((creator) => {
    const own = blocks.filter((e) => e.creator === creator);
    const prefix = pascal(creator.slice(creator.lastIndexOf(".") + 1));
    const arms = own.map(({ name, description, payload }) => {
      const { description: _payloadDescription, ...body } = payload;
      const schema = schemaOfEvent(body);
      return define(`${prefix}${pascal(name)}`, {
        type: "object",
        ...(description !== undefined ? { description } : {}),
        properties: {
          block_id: blockId,
          [CREATOR_TAG]: { ...creatorName, ...tag(creator) },
          [EVENT_TAG]: { ...eventName, ...tag(name) },
          payload: schema,
        },
        required: withTags(
          [...envelopeRequired, ...(hasRequired(schema) ? ["payload"] : [])],
          CREATOR_TAG,
          EVENT_TAG,
        ),
      });
    });
    return define(`${prefix}BlockEvent`, {
      anyOf: [
        ...arms,
        openArm(
          EVENT_TAG,
          own.map((e) => e.name),
          {
            block_id: blockId,
            [CREATOR_TAG]: { ...creatorName, ...tag(creator) },
            payload: anyPayload,
          },
          withTags(envelopeRequired, CREATOR_TAG),
        ),
      ],
    });
  });
  const blockUnion = define(BLOCK_EVENTS, {
    anyOf: [
      ...creatorArms,
      openArm(
        CREATOR_TAG,
        creators,
        { block_id: blockId, [EVENT_TAG]: eventName, payload: anyPayload },
        envelopeRequired,
      ),
    ],
  });

  const sessionEvents = control.filter((e) => e.scope === "session");
  const sessionUnion = define(SESSION_EVENTS, {
    anyOf: [
      ...sessionEvents.map((e) =>
        e.name === BLOCK_ENVELOPE
          ? eventArm(e.name, e.description, blockUnion, true)
          : eventArm(e.name, e.description, schemaOfEvent(e.payload), hasRequired(e.payload)),
      ),
      openArm(
        "type",
        sessionEvents.map((e) => e.name),
        { payload: {} },
        ["type"],
      ),
    ],
  });

  const serverEvents = control.filter((e) => e.scope === "server");
  if (serverEvents.some((e) => e.name === SESSION_ENVELOPE)) {
    fail(`llms.txt lists ${SESSION_ENVELOPE} as an event of its own`);
  }
  define(EVENTS_ROOT, {
    anyOf: [
      ...serverEvents.map((e) =>
        eventArm(e.name, e.description, schemaOfEvent(e.payload), hasRequired(e.payload)),
      ),
      eventArm(
        SESSION_ENVELOPE,
        undefined,
        {
          type: "object",
          properties: { session_id: { type: "string" }, event: sessionUnion },
          required: ["session_id", "event"],
        },
        true,
      ),
      openArm("type", [...serverEvents.map((e) => e.name), SESSION_ENVELOPE], { payload: {} }, [
        "type",
      ]),
    ],
  });

  writeModel(
    path.join(outDir, `${EVENTS_MODULE}.json`),
    convertJsonRpcToSmithy<Peer>({
      namespace: `com.superlogical.rex.${EVENTS_MODULE}`,
      serviceName: pascal(EVENTS_MODULE),
      version: apiRevision,
      peers: PEERS,
      definitions: definitions.toRecord(),
      methods: [],
      roots: [EVENTS_ROOT],
    }),
  );
  console.log(
    `✅ rex ${EVENTS_MODULE}: ${serverEvents.length} server events, ${sessionEvents.length} session events, ${blocks.length} block events from ${creators.length} creators`,
  );
};

eventsModel();

if (total !== methods.length + blockMethods) {
  fail(`converted ${total} methods, help.json lists ${methods.length + blockMethods}`);
}
console.log(
  `✅ rex API revision ${apiRevision}: ${methods.length} methods and ${blockMethods} block methods in ${models.size} models`,
);

await finalizeConvert({
  root,
  operationNaming: "as-is",
  telemetry: { ...JSONRPC_TELEMETRY, system: "rex", prefix: "service" },
});
