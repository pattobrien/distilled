#!/usr/bin/env -S node --conditions=bun
import * as fs from "node:fs";
import * as path from "node:path";
import {
  convertJsonRpcToSmithy,
  JSONRPC_TELEMETRY,
  type JsonRpcMethod,
} from "@distilled.cloud/dev/codegen/jsonrpc";
import { clearModels, writeModel } from "@distilled.cloud/dev/codegen/models";
import { finalizeConvert } from "@distilled.cloud/dev/codegen/patches";
import { resolveSpecPath } from "@distilled.cloud/dev/codegen/spec-path";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, ".generated-specs");

const VERSIONS = ["v1", "v2"] as const;
const PEERS = ["agent", "client"] as const;
type Peer = (typeof PEERS)[number];
type Side = Peer | "protocol";

const SIDES: Readonly<Record<string, Side>> = {
  agent: "agent",
  client: "client",
  protocol: "protocol",
};
const META_SIDES = {
  agentMethods: "agent",
  clientMethods: "client",
  protocolMethods: "protocol",
} as const;

const OPERATION_NAMES: Readonly<Record<string, string>> = {
  "auth/login": "Login",
  "auth/logout": "Logout",
  "auth/status": "GetAuthStatus",
  "auth/status_update": "UpdateAuthStatus",
  "session/cancel": "CancelSession",
  "session/options": "GetSessionOptions",
  "session/update": "UpdateSession",
  "terminal/output": "GetTerminalOutput",
};

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const readJson = (file: string): Readonly<Record<string, unknown>> => {
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(value)) throw new Error(`${file} is not a JSON object`);
  return value;
};

interface Annotated {
  readonly method: string;
  readonly side: Side;
  readonly params?: string;
  readonly result?: string;
  readonly notification?: string;
}

const ROLE = /(Request|Response|Notification)$/;

const annotatedMethods = (
  version: string,
  defs: Readonly<Record<string, unknown>>,
): Annotated[] => {
  const byKey = new Map<
    string,
    { method: string; side: Side; defs: Partial<Record<string, string>> }
  >();
  for (const [name, def] of Object.entries(defs)) {
    if (!isRecord(def)) continue;
    const method = def["x-method"];
    const rawSide = def["x-side"];
    if (method === undefined && rawSide === undefined) continue;
    if (typeof method !== "string" || typeof rawSide !== "string") {
      throw new Error(
        `acp ${version}: ${name} has x-method ${String(method)} and x-side ${String(rawSide)}`,
      );
    }
    const side = SIDES[rawSide];
    if (side === undefined)
      throw new Error(`acp ${version}: ${name} (${method}) has unknown x-side ${rawSide}`);
    const role = ROLE.exec(name)?.[1];
    if (role === undefined) {
      throw new Error(
        `acp ${version}: ${name} (${method}) is not named *Request, *Response or *Notification`,
      );
    }
    const key = `${side} ${method}`;
    const entry = byKey.get(key) ?? { method, side, defs: {} };
    if (entry.defs[role] !== undefined) {
      throw new Error(
        `acp ${version}: ${method} (${side}) has two ${role} definitions, ${entry.defs[role]} and ${name}`,
      );
    }
    entry.defs[role] = name;
    byKey.set(key, entry);
  }
  return [...byKey.values()].map(({ method, side, defs: d }) => {
    const request = d.Request !== undefined || d.Response !== undefined;
    if (
      request &&
      (d.Request === undefined || d.Response === undefined || d.Notification !== undefined)
    ) {
      throw new Error(
        `acp ${version}: ${method} (${side}) needs a *Request and a *Response, has ${Object.values(d).join(", ")}`,
      );
    }
    return request
      ? { method, side, params: d.Request, result: d.Response }
      : { method, side, notification: d.Notification };
  });
};

const checkMeta = (
  version: string,
  meta: Readonly<Record<string, unknown>>,
  methods: readonly Annotated[],
): void => {
  if (meta.version !== Number(version.slice(1))) {
    throw new Error(`acp ${version}: meta.json says version ${String(meta.version)}`);
  }
  const listed = new Map<string, Side>();
  for (const [key, side] of Object.entries(META_SIDES)) {
    const group = meta[key];
    if (!isRecord(group)) throw new Error(`acp ${version}: meta.json has no ${key}`);
    for (const wire of Object.values(group)) {
      if (typeof wire !== "string")
        throw new Error(`acp ${version}: meta.json ${key} lists ${String(wire)}`);
      if (listed.has(wire)) throw new Error(`acp ${version}: meta.json lists ${wire} twice`);
      listed.set(wire, side);
    }
  }
  for (const m of methods) {
    const side = listed.get(m.method);
    if (side === undefined)
      throw new Error(`acp ${version}: ${m.method} (${m.side}) is not in meta.json`);
    if (side !== m.side)
      throw new Error(`acp ${version}: ${m.method} is x-side ${m.side} but meta.json ${side}`);
    listed.delete(m.method);
  }
  for (const [wire, side] of listed) {
    throw new Error(
      `acp ${version}: meta.json lists ${wire} (${side}) but no definition has x-method ${wire}`,
    );
  }
};

const defRef = (name: string | undefined): string | undefined =>
  name === undefined ? undefined : `#/$defs/${name}`;

const checkXMethods = (version: string, xMethods: unknown, methods: readonly Annotated[]): void => {
  if (xMethods === undefined) return;
  if (!isRecord(xMethods)) throw new Error(`acp ${version}: x-methods is not an object`);
  const declared = new Map<string, Readonly<Record<string, unknown>>>();
  for (const [side, group] of Object.entries(xMethods)) {
    if (SIDES[side] === undefined || !isRecord(group))
      throw new Error(`acp ${version}: x-methods has side ${side}`);
    for (const [wire, entry] of Object.entries(group)) {
      if (!isRecord(entry))
        throw new Error(`acp ${version}: x-methods ${side} ${wire} is not an object`);
      declared.set(`${side} ${wire}`, entry);
    }
  }
  for (const m of methods) {
    const key = `${m.side} ${m.method}`;
    const entry = declared.get(key);
    if (entry === undefined)
      throw new Error(`acp ${version}: ${m.method} (${m.side}) is not in x-methods`);
    const want = {
      request: defRef(m.params),
      result: defRef(m.result),
      notification: defRef(m.notification),
    };
    const got = { request: entry.request, result: entry.result, notification: entry.notification };
    if (JSON.stringify(want) !== JSON.stringify(got)) {
      throw new Error(
        `acp ${version}: ${m.method} (${m.side}) is ${JSON.stringify(want)} by x-method/x-side but ${JSON.stringify(got)} in x-methods`,
      );
    }
    declared.delete(key);
  }
  for (const key of declared.keys()) {
    throw new Error(
      `acp ${version}: x-methods declares ${key} but no definition has that x-method and x-side`,
    );
  }
};

const SUFFIX = /(Request|Notification)$/;

const toMethod = (m: Annotated): JsonRpcMethod<Peer> => {
  const params = m.params ?? m.notification;
  return {
    method: m.method,
    kind: m.notification === undefined ? "request" : "notification",
    handledBy: m.side === "protocol" ? "either" : m.side,
    ...(params !== undefined ? { params } : {}),
    ...(m.result !== undefined ? { result: m.result } : {}),
    name: OPERATION_NAMES[m.method] ?? params?.replace(SUFFIX, ""),
  };
};

clearModels(outDir);

for (const version of VERSIONS) {
  const schema = readJson(
    resolveSpecPath(root, `specs/spec-mirror-acp/specs/${version}/schema.json`),
  );
  const meta = readJson(resolveSpecPath(root, `specs/spec-mirror-acp/specs/${version}/meta.json`));
  const defs = schema.$defs;
  if (!isRecord(defs)) throw new Error(`acp ${version}: schema.json has no $defs`);

  const annotated = annotatedMethods(version, defs).sort((a, b) =>
    a.side === b.side ? a.method.localeCompare(b.method) : a.side.localeCompare(b.side),
  );
  checkMeta(version, meta, annotated);
  checkXMethods(version, schema["x-methods"], annotated);

  const methods = annotated.map(toMethod);
  const model = convertJsonRpcToSmithy<Peer>({
    namespace: `com.agentclientprotocol.${version}`,
    serviceName: "AgentClientProtocol",
    version: String(meta.version),
    peers: PEERS,
    definitions: defs,
    methods,
  });
  writeModel(path.join(outDir, `${version}.json`), model);
  const count = (side: Side, kind: string) =>
    annotated.filter(
      (m) => m.side === side && (m.notification === undefined) === (kind === "request"),
    ).length;
  console.log(
    `✅ acp ${version}: agent handles ${count("agent", "request")} requests and ${count("agent", "notification")} notifications, ` +
      `client ${count("client", "request")} and ${count("client", "notification")}, either ${count("protocol", "request")} and ${count("protocol", "notification")}`,
  );
}

await finalizeConvert({ root, operationNaming: "as-is", telemetry: JSONRPC_TELEMETRY });
