/**
 * JSON-RPC 2.0 emission (dev-time only; runtime: `@distilled.cloud/core/jsonrpc`).
 *
 * A model from {@link convertJsonRpcToSmithy} becomes one shapes module, the
 * types and schemas of every method, compiled by {@link generateService},
 * and one module per peer. A peer's module holds what it sends, an
 * `API.OperationMethod` for each method the other peer handles, and what it
 * answers: the inbound table, its `<Peer>Handlers<R>` type and `handlers`.
 * A method either peer handles is in both halves of both modules.
 */

import { generateService, type EmittedMember, type SdkSpec } from "./generator.ts";
import {
  JSONRPC_HANDLED_BY_TRAIT,
  JSONRPC_METHOD_TRAIT,
  JSONRPC_NOTIFICATION_TRAIT,
  JSONRPC_OPEN_TAG_TRAIT,
  JSONRPC_PROTOCOL_TRAIT,
} from "./jsonrpc.ts";
import { local, lowerFirst, oneLine, q, upperFirst } from "./naming.ts";
import { collectOperations, type OpEntry } from "./operations.ts";
import {
  ATTRIBUTES_TRAIT as TELEMETRY_ATTRIBUTES_TRAIT,
  OPERATION_TRAIT as TELEMETRY_OPERATION_TRAIT,
  SERVICE_TRAIT as TELEMETRY_SERVICE_TRAIT,
} from "./telemetry.ts";

/** The hand-written names a peer module builds on, and where they live. */
export interface JsonRpcRuntimeNames {
  /** Module path of the protocol, from a peer module. */
  readonly protocolModule: string;
  /** The `JsonRpc.jsonRpcProtocol` value. */
  readonly protocol: string;
  /** The connection's context key: what every operation requires. */
  readonly connection: string;
  /** What an outbound request fails with. */
  readonly requestError: string;
  /** What an outbound notification fails with. */
  readonly notificationError: string;
  /** What a request handler may fail with. */
  readonly handlerError: string;
  /** Module path of the service errors, from a peer module. */
  readonly errorsModule: string;
  /** The list of error classes every request may fail with. */
  readonly serviceErrors: string;
}

export interface JsonRpcEmitOptions {
  /**
   * How the shapes module is compiled. Operations, their declarations and
   * their roots belong to the peer modules, and inbound handlers decode with
   * codecs, so the spec leaves out `operation`, `operationDecl`,
   * `extraRoots` and `footer`.
   */
  readonly shapes: SdkSpec;
  /** Module path of the shapes module, from a peer module. */
  readonly shapesModule: string;
  readonly runtime: JsonRpcRuntimeNames;
  readonly sourceNote?: string;
  readonly peers?: readonly string[];
}

export interface JsonRpcPeerModule {
  readonly peer: string;
  readonly code: string;
  readonly outbound: number;
  readonly inbound: number;
}

export interface GeneratedJsonRpc {
  readonly shapes: string;
  readonly peers: readonly JsonRpcPeerModule[];
  readonly operations: number;
}

interface Method {
  readonly op: OpEntry;
  readonly name: string;
  readonly wire: string;
  readonly notification: boolean;
  readonly handledBy: readonly string[];
  readonly input: string;
  readonly output: string | undefined;
  readonly doc: string | undefined;
}

const fail = (message: string): never => {
  throw new Error(`jsonrpc: ${message}`);
};

const ANY_RESULT = "smithy.api#Document";

const OWN_SPEC_KEYS = ["operation", "operationDecl", "extraRoots", "footer"] as const;

const definitionRoots = (shapes: Record<string, any>): readonly string[] => {
  const service = Object.values(shapes).find((d) => d?.type === "service");
  const roots = service?.traits?.[JSONRPC_PROTOCOL_TRAIT]?.roots ?? [];
  if (!Array.isArray(roots) || roots.some((id) => typeof id !== "string" || !shapes[id])) {
    fail(`${JSONRPC_PROTOCOL_TRAIT} roots must list shapes of the model`);
  }
  return roots;
};

const servicePeers = (shapes: Record<string, any>): readonly [string, string] => {
  const services = Object.entries(shapes).filter(([, d]) => d?.type === "service");
  if (services.length !== 1) fail(`a model needs one service, found ${services.length}`);
  const [id, service] = services[0]!;
  const peers = service.traits?.[JSONRPC_PROTOCOL_TRAIT]?.peers;
  if (
    !Array.isArray(peers) ||
    peers.length !== 2 ||
    peers.some((p) => typeof p !== "string" || !/^[a-z][A-Za-z0-9]*$/.test(p)) ||
    peers[0] === peers[1]
  ) {
    fail(`${id} needs ${JSONRPC_PROTOCOL_TRAIT} with two distinct camelCase peers`);
  }
  return [peers[0], peers[1]];
};

const methodOf = (shapes: Record<string, any>, op: OpEntry, peers: readonly string[]): Method => {
  const traits = op.def.traits ?? {};
  const wire = traits[JSONRPC_METHOD_TRAIT];
  if (typeof wire !== "string" || wire === "") fail(`${op.id} has no ${JSONRPC_METHOD_TRAIT}`);
  const handledBy = traits[JSONRPC_HANDLED_BY_TRAIT];
  if (
    !Array.isArray(handledBy) ||
    handledBy.length === 0 ||
    handledBy.some((p) => !peers.includes(p))
  ) {
    fail(`${op.id}: ${JSONRPC_HANDLED_BY_TRAIT} must list peers of ${peers.join(", ")}`);
  }
  if ((op.def.errors ?? []).length > 0) {
    fail(`${op.id} declares its own errors; a JSON-RPC method fails with the service's errors`);
  }
  const notification = JSONRPC_NOTIFICATION_TRAIT in traits;
  const name = local(op.id);
  const ns = op.id.slice(0, op.id.indexOf("#"));
  const named = (target: string | undefined, suffix: string): string => {
    if (target === undefined || target === "smithy.api#Unit") {
      const id = `${ns}#${name}${suffix}`;
      if (shapes[id] !== undefined) fail(`${id} is taken; it would name the ${suffix} of ${name}`);
      shapes[id] = { type: "structure", members: {} };
      return id;
    }
    if (target.startsWith("smithy.api#") || shapes[target] === undefined) {
      fail(`${op.id}: ${target} is not a shape of the model`);
    }
    return target;
  };
  const input = named(op.def.input?.target, "Request");
  const outputTarget = op.def.output?.target;
  if (notification && outputTarget !== undefined && outputTarget !== "smithy.api#Unit") {
    fail(`${op.id} is a notification with a result`);
  }
  return {
    op,
    name,
    wire,
    notification,
    handledBy,
    input,
    output: notification
      ? undefined
      : outputTarget === ANY_RESULT
        ? ANY_RESULT
        : named(outputTarget, "Response"),
    doc: oneLine(traits["smithy.api#documentation"]),
  };
};

interface Telemetry {
  readonly code: string;
  readonly span: (method: Method) => string;
}

const telemetryOf = (shapes: Record<string, any>, methods: readonly Method[]): Telemetry => {
  const service = Object.values(shapes).find((shape) => shape?.type === "service");
  const trait = service?.traits?.[TELEMETRY_SERVICE_TRAIT];
  if (trait === undefined) return { code: "", span: () => "" };
  const { system, attributes, responseHeaders, hosts, propagation, ...rest } = trait;
  if ((responseHeaders ?? []).length > 0 || hosts !== undefined || propagation !== undefined) {
    fail(
      `${TELEMETRY_SERVICE_TRAIT} sets responseHeaders, hosts or propagation, which are HTTP; a JSON-RPC service has none`,
    );
  }
  if (Object.keys(rest).length > 0) {
    fail(
      `${TELEMETRY_SERVICE_TRAIT} has keys ${Object.keys(rest).join(", ")} this emitter can't emit`,
    );
  }
  const names = new Map<string, string>();
  for (const m of methods) {
    const opTrait = m.op.def.traits?.[TELEMETRY_OPERATION_TRAIT];
    if (opTrait === undefined) continue;
    const { name, method: _method, ...other } = opTrait;
    if (Object.keys(other).length > 0) {
      fail(`${m.op.id}: ${TELEMETRY_OPERATION_TRAIT} has keys this emitter can't emit`);
    }
    if (typeof name === "string") names.set(m.name, name);
    for (const member of Object.values<any>(shapes[m.input]?.members ?? {})) {
      if (TELEMETRY_ATTRIBUTES_TRAIT in (member.traits ?? {})) {
        fail(`${m.input}: input attributes (${TELEMETRY_ATTRIBUTES_TRAIT}) are not emitted`);
      }
    }
  }
  const prefixes = [...names].flatMap(([op, name]) =>
    name.endsWith(`.${op}`) ? [name.slice(0, -(op.length + 1))] : [],
  );
  const prefix = prefixes[0];
  const data = {
    system,
    ...(attributes !== undefined ? { attributes } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
  };
  return {
    code: `const TELEMETRY = ${JSON.stringify(data)} as const;\n\n`,
    span: (m) => {
      const name = names.get(m.name);
      const config =
        name === undefined || name === `${prefix}.${m.name}`
          ? q(m.name)
          : JSON.stringify({ op: m.name, name });
      return `  telemetry: TELEMETRY,\n  span: ${config},\n`;
    },
  };
};

/**
 * The catch-all arm's discriminator: typed `OpenTag` (core `open-tag`), and
 * checked to be a string that is none of the union's other tags, so a known
 * tag never decodes as the catch-all arm. A discriminator the arm leaves
 * untyped is `openValue`: any value but those tags.
 */
const OPEN_TAG_IMPORTS =
  `import { fromNode } from "@distilled.cloud/core/schema-lite-impl";\n` +
  `import type { OpenTag } from "@distilled.cloud/core/open-tag";\n`;
const OPEN_TAG_CHECK =
  `const openTag = (known: ReadonlyArray<string>) =>\n` +
  `  fromNode({\n` +
  `    _tag: "Declaration",\n` +
  `    typeParameters: [],\n` +
  `    annotations: { identifier: "OpenTag" },\n` +
  `    check: (u) => typeof u === "string" && !known.includes(u),\n` +
  `  });\n\n`;
const OPEN_VALUE_TYPE = "OpenTag | number | boolean | null | object";
const OPEN_VALUE_CHECK =
  `const openValue = (known: ReadonlyArray<string>) =>\n` +
  `  fromNode({\n` +
  `    _tag: "Declaration",\n` +
  `    typeParameters: [],\n` +
  `    annotations: { identifier: "OpenValue" },\n` +
  `    check: (u) => !(typeof u === "string" && known.includes(u)),\n` +
  `  });\n\n`;

interface OpenTagMember {
  readonly known: readonly string[];
  readonly anyValue: boolean;
}

const openTagOf = (
  m: Pick<EmittedMember, "name" | "target" | "nullable" | "traits">,
): OpenTagMember | undefined => {
  const trait = m.traits[JSONRPC_OPEN_TAG_TRAIT];
  if (trait === undefined) return undefined;
  const known = trait.known;
  if (!Array.isArray(known) || known.some((tag) => typeof tag !== "string")) {
    fail(`${m.name}: ${JSONRPC_OPEN_TAG_TRAIT} needs {known: string[]}`);
  }
  const anyValue = m.target === "smithy.api#Document";
  if ((m.target !== "smithy.api#String" && !anyValue) || m.nullable) {
    fail(`${m.name}: an open tag is a non-null string or an untyped value`);
  }
  return { known, anyValue };
};

const openTagKinds = (shapes: Record<string, any>): ReadonlySet<"string" | "any"> =>
  new Set(
    Object.values(shapes).flatMap((shape) =>
      Object.entries<any>(shape?.members ?? {}).flatMap(([name, member]) => {
        const open = openTagOf({
          name,
          target: member?.target,
          nullable: false,
          traits: member?.traits ?? {},
        });
        return open === undefined ? [] : [open.anyValue ? ("any" as const) : ("string" as const)];
      }),
    ),
  );

/** Compile one JSON-RPC model into its shapes module and one module per peer. */
export const generateJsonRpc = (model: any, options: JsonRpcEmitOptions): GeneratedJsonRpc => {
  for (const key of OWN_SPEC_KEYS) {
    if (options.shapes[key] !== undefined) fail(`the shapes spec may not set ${key}`);
  }
  const shapes: Record<string, any> = model.shapes ?? {};
  const peers = servicePeers(shapes);
  const emitted = options.peers ?? peers;
  if (emitted.length === 0) fail("peers names no peer to emit");
  for (const peer of emitted) {
    if (!peers.includes(peer)) fail(`peers names ${peer}, not a peer of ${peers.join(", ")}`);
  }
  const methods = collectOperations(shapes).map((op) => methodOf(shapes, op, peers));
  const exportNames = new Map<string, Method>();
  for (const m of methods) {
    const exportName = lowerFirst(m.name);
    const other = exportNames.get(exportName);
    if (other !== undefined) fail(`${m.op.id} and ${other.op.id} both export ${exportName}`);
    exportNames.set(exportName, m);
  }
  const roots = [
    ...methods.flatMap((m) =>
      m.output === undefined || m.output === ANY_RESULT ? [m.input] : [m.input, m.output],
    ),
    ...definitionRoots(shapes),
  ];

  const shapesOnly = {
    ...model,
    shapes: Object.fromEntries(
      Object.entries(shapes).filter(([, d]) => d?.type !== "operation" && d?.type !== "service"),
    ),
  };
  const banner = `// AUTO-GENERATED by scripts/generate.ts${
    options.sourceNote ? ` from ${options.sourceNote}` : ""
  }. Do not edit.\n`;
  const spec = options.shapes;
  const kinds = openTagKinds(shapesOnly.shapes);
  const openHeader =
    kinds.size === 0
      ? ""
      : `${OPEN_TAG_IMPORTS}\n${kinds.has("string") ? OPEN_TAG_CHECK : ""}${kinds.has("any") ? OPEN_VALUE_CHECK : ""}`;
  const header =
    spec.header ?? (() => `${banner}import * as S from "@distilled.cloud/core/schema-lite";\n\n`);
  const shapesModule = generateService(shapesOnly, {
    ...spec,
    header: (ctx) => `${header(ctx)}${openHeader}`,
    memberTsType: (m, tsRef) => {
      const open = openTagOf(m);
      if (open === undefined) return spec.memberTsType?.(m, tsRef);
      return open.anyValue ? OPEN_VALUE_TYPE : "OpenTag";
    },
    memberSchema: (m, ref) => {
      const open = openTagOf(m);
      if (open === undefined) return spec.memberSchema?.(m, ref);
      return `${open.anyValue ? "openValue" : "openTag"}(${JSON.stringify(open.known)})`;
    },
    extraRoots: () => roots,
  });
  if (shapesModule.code === "") fail("the model has no methods and no root definitions");

  const telemetry = telemetryOf(shapes, methods);
  const rt = options.runtime;
  const peerModule = (peer: string): JsonRpcPeerModule => {
    const outbound = methods.filter((m) => m.handledBy.some((p) => p !== peer));
    const inbound = methods.filter((m) => m.handledBy.includes(peer));
    const used = new Set<string>();
    const use = (id: string): string => {
      const name = local(id);
      used.add(name);
      return name;
    };
    let anyResult = false;
    const result = (id: string): { readonly type: string; readonly schema: string } => {
      if (id !== ANY_RESULT) {
        const name = use(id);
        return { type: name, schema: name };
      }
      anyResult = true;
      return { type: "unknown", schema: "S.Unknown" };
    };
    const handlersType = `${upperFirst(peer)}Handlers`;

    const sends = outbound.map((m) => {
      const doc = m.doc ? `/** ${m.doc} */\n` : "";
      const input = use(m.input);
      const span = telemetry.span(m);
      if (m.output === undefined) {
        return (
          `${doc}export const ${lowerFirst(m.name)}: API.OperationMethod<${input}, void, ${rt.notificationError}, ${rt.connection}> =\n` +
          `  JsonRpc.notification(() => ({\n` +
          `  method: ${q(m.wire)},\n  input: ${input},\n  protocol: ${rt.protocol},\n${span}}));\n`
        );
      }
      const output = result(m.output);
      return (
        `${doc}export const ${lowerFirst(m.name)}: API.OperationMethod<${input}, ${output.type}, ${rt.requestError}, ${rt.connection}> =\n` +
        `  JsonRpc.request(() => ({\n` +
        `  method: ${q(m.wire)},\n  input: ${input},\n  output: ${output.schema},\n` +
        `  serviceErrors: ${rt.serviceErrors},\n  protocol: ${rt.protocol},\n${span}}));\n`
      );
    });

    const table = inbound.map((m) => {
      const input = use(m.input);
      if (m.output === undefined) {
        return `  ${lowerFirst(m.name)}: JsonRpc.inboundNotification<${input}>(${q(m.wire)}, () => ({ input: ${input} })),`;
      }
      const output = result(m.output);
      return (
        `  ${lowerFirst(m.name)}: JsonRpc.inboundRequest<${input}, ${output.type}, ${rt.handlerError}>(${q(m.wire)}, () => ({\n` +
        `    input: ${input},\n    output: ${output.schema},\n  })),`
      );
    });
    const handlerFields = inbound.map((m) => {
      const doc = m.doc ? `  /** ${m.doc} */\n` : "";
      const input = local(m.input);
      const effect =
        m.output === undefined
          ? `Effect.Effect<void, never, R>`
          : `Effect.Effect<${m.output === ANY_RESULT ? "unknown" : local(m.output)}, ${rt.handlerError}, R>`;
      return `${doc}  readonly ${lowerFirst(m.name)}?: (params: ${input}) => ${effect};`;
    });

    const runtimeImports = [
      ...(outbound.length > 0 ? [rt.protocol] : []),
      `type ${rt.connection}`,
      ...(outbound.some((m) => m.output !== undefined) ? [`type ${rt.requestError}`] : []),
      ...(outbound.some((m) => m.output === undefined) ? [`type ${rt.notificationError}`] : []),
      ...(inbound.some((m) => m.output !== undefined) ? [`type ${rt.handlerError}`] : []),
    ];
    if (anyResult && used.has("S")) fail(`a shape named S hides the schema module ${peer} needs`);
    const header =
      banner +
      `import type * as API from "@distilled.cloud/core/api";\n` +
      `import * as JsonRpc from "@distilled.cloud/core/jsonrpc";\n` +
      (anyResult ? `import * as S from "@distilled.cloud/core/schema-lite";\n` : "") +
      (inbound.length > 0 ? `import type * as Effect from "effect/Effect";\n` : "") +
      (outbound.some((m) => m.output !== undefined)
        ? `import { ${rt.serviceErrors} } from ${q(rt.errorsModule)};\n`
        : "") +
      `import { ${runtimeImports.join(", ")} } from ${q(rt.protocolModule)};\n` +
      (used.size > 0
        ? `import { ${[...used].sort().join(", ")} } from ${q(options.shapesModule)};\n`
        : "") +
      `\nexport type { ${rt.connection} };\n\n`;
    const body =
      (outbound.length > 0 ? telemetry.code : "") +
      sends.join("\n") +
      (inbound.length === 0
        ? ""
        : `\nexport const inbound = {\n${table.join("\n")}\n};\n\n` +
          `export interface ${handlersType}<R = never> {\n${handlerFields.join("\n")}\n}\n\n` +
          `export const handlers = <R = never>(implementation: ${handlersType}<R>): JsonRpc.Handlers<R> =>\n` +
          `  JsonRpc.handlers(inbound, implementation);\n`);
    return { peer, code: header + body, outbound: outbound.length, inbound: inbound.length };
  };

  const modules = peers.filter((peer) => emitted.includes(peer)).map(peerModule);
  if (options.peers !== undefined) {
    for (const module of modules) {
      if (module.outbound === 0 && module.inbound === 0) {
        fail(`peers names ${module.peer}, which neither sends nor answers a method`);
      }
    }
  }
  return {
    shapes: shapesModule.code,
    peers: modules.filter((module) => module.outbound > 0 || module.inbound > 0),
    operations: methods.length,
  };
};
