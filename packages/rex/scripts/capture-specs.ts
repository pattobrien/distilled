#!/usr/bin/env node
/**
 * capture-specs — what a Rex server says about its own API → manual-specs/.
 *
 * Starts the installed Rex server on a socket, home and state directory of its
 * own, with an empty config, and never talks to the user's server. Pass the
 * path of another `rex` to capture that one.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const DEFAULT_REX = join(
  homedir(),
  "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex",
);
const SPECS_DIR = join(import.meta.dirname, "../manual-specs");
const HELP_PATH = "/api/help";
const READY_TIMEOUT_MS = 30_000;
const CREATORS_TIMEOUT_MS = 60_000;
const POLL_MS = 250;
const REQUEST_TIMEOUT_MS = 10_000;
const CLI_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;

type Json = Record<string, unknown>;
type Help = Json & { http: Json; methods: Json[]; block_types: unknown[] };
type CreatorList = Json & { creators: Json[] };

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNamedList = (value: unknown): value is Json[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => isObject(item) && typeof item.name === "string");

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function checkHelp(help: unknown): asserts help is Help {
  check(isObject(help), `${HELP_PATH}: not a JSON object`);
  check(isObject(help.http) && help.http.help_path === HELP_PATH, `${HELP_PATH}: no http paths`);
  check(isNamedList(help.methods), `${HELP_PATH}: no methods`);
  const names = new Set(help.methods.map((method) => method.name));
  for (const name of ["server.version", "block_creator.list"]) {
    check(names.has(name), `${HELP_PATH}: no ${name} method`);
  }
  check(
    Array.isArray(help.block_types) && help.block_types.length > 0,
    `${HELP_PATH}: no block_types`,
  );
}

function checkLlmsTxt(llms: string) {
  check(llms.startsWith("# Rex API\n"), "llms.txt: not the Rex API reference");
}

function checkBlockCreators(result: unknown): asserts result is CreatorList {
  check(isObject(result) && isNamedList(result.creators), "block_creator.list: no creators");
}

function creatorsReady(list: CreatorList): boolean {
  let ready = true;
  for (const creator of list.creators) {
    if (!("availability" in creator)) continue;
    const { availability } = creator;
    const label = `block_creator.list ${String(creator.name)}: availability`;
    check(isObject(availability), `${label} ${JSON.stringify(availability)}`);
    check(availability.state === "starting", `${label} ${JSON.stringify(availability)}`);
    ready = false;
  }
  return ready;
}

function checkSameCreators(help: Help, list: CreatorList) {
  const types = help.block_types.map((type) => (isObject(type) ? type.creator : undefined));
  const names = list.creators.map((creator) => creator.name);
  const typeSet = new Set(types);
  const same =
    types.every((type) => typeof type === "string") &&
    typeSet.size === types.length &&
    new Set(names).size === names.length &&
    typeSet.size === names.length &&
    names.every((name) => typeSet.has(name));
  check(
    same,
    `${HELP_PATH} block_types ${JSON.stringify(types)} differ from block_creator.list ${JSON.stringify(names)}`,
  );
}

function settledCreators(before: CreatorList, after: CreatorList, help: Help): boolean {
  if (!creatorsReady(after) || toJson(before) !== toJson(after)) return false;
  checkSameCreators(help, after);
  return true;
}

const without = (object: Json, key: string) =>
  Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

const capturedCreators = (list: CreatorList) => ({
  ...without(list, "generation"),
  creators: list.creators.map((creator) => without(creator, "host_id")),
});

function checkServerVersion(result: unknown): asserts result is Json {
  check(isObject(result), "server.version: not a JSON object");
  check(typeof result.rex_version === "string", "server.version: no rex_version");
  check(typeof result.api_revision === "number", "server.version: no api_revision");
}

const toJson = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

const getOverSocket = (socketPath: string, path: string) =>
  new Promise<string>((resolve, reject) => {
    const options = {
      socketPath,
      path,
      headers: { host: "localhost" },
      timeout: REQUEST_TIMEOUT_MS,
    };
    const req = request(options, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (response.statusCode === 200) resolve(body);
        else reject(new Error(`GET ${path}: ${response.statusCode} ${body}`));
      });
    });
    req.on("timeout", () =>
      req.destroy(new Error(`GET ${path}: idle for ${REQUEST_TIMEOUT_MS} ms`)),
    );
    req.on("error", reject);
    req.end();
  });

/** An environment that shows Rex neither the user's files nor their server. */
const isolatedEnv = (home: string): NodeJS.ProcessEnv => ({
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin:/bin",
  SHELL: "/bin/sh",
});

/** The capture is public: it must not name the user or their files. */
function checkAnonymous(files: Readonly<Record<string, string>>, work: string) {
  const personal = [work, homedir(), userInfo().username];
  for (const [file, text] of Object.entries(files)) {
    for (const value of personal) {
      const found = new RegExp(`(?<![A-Za-z0-9])${RegExp.escape(value)}(?![A-Za-z0-9])`, "i");
      check(!found.test(text), `${file}: contains ${value}`);
    }
  }
}

const rexApiCall = (
  rex: string,
  env: NodeJS.ProcessEnv,
  socketPath: string,
  method: string,
): unknown => {
  const args = ["api", "call", "--server", `unix://${socketPath}`, "--autostart=false", method];
  const result = spawnSync(rex, args, { env, encoding: "utf8", timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`rex ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  }
  return JSON.parse(result.stdout);
};

const stop = async (server: ChildProcess) => {
  if (server.pid === undefined || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, "exit");
  server.kill("SIGTERM");
  const kill = setTimeout(() => server.kill("SIGKILL"), STOP_TIMEOUT_MS);
  await exited;
  clearTimeout(kill);
};

async function main() {
  const rex = process.argv[2] ?? DEFAULT_REX;
  const work = await mkdtemp(join(tmpdir(), "rex-spec-"));
  try {
    const socketPath = join(work, "rex.sock");
    const config = join(work, "init.lua");
    const env = isolatedEnv(work);
    await writeFile(config, "");
    console.log(`Starting ${rex}...`);
    const server = spawn(
      rex,
      [
        "server",
        "run",
        "--listen",
        `unix://${socketPath}`,
        "--state-dir",
        join(work, "state"),
        "--config",
        config,
        "--restore=false",
      ],
      { env, stdio: ["ignore", "inherit", "inherit"] },
    );
    let spawnError: Error | undefined;
    server.on("error", (error) => {
      spawnError = error;
    });
    const interrupt = (signal: NodeJS.Signals) => {
      server.kill("SIGKILL");
      rmSync(work, { recursive: true, force: true });
      console.error(`Interrupted by ${signal}`);
      process.exit(1);
    };
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    const alive = () => {
      if (spawnError !== undefined) throw spawnError;
      if (server.exitCode !== null || server.signalCode !== null) {
        throw new Error(`rex server exited ${server.exitCode ?? server.signalCode}`);
      }
    };
    const pause = () => new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const listCreators = () => {
      const list = rexApiCall(rex, env, socketPath, "block_creator.list");
      checkBlockCreators(list);
      return list;
    };
    try {
      const deadline = Date.now() + READY_TIMEOUT_MS;
      for (let answered = false; !answered;) {
        await pause();
        alive();
        try {
          await getOverSocket(socketPath, HELP_PATH);
          answered = true;
        } catch (error) {
          if (Date.now() > deadline) throw new Error(`${HELP_PATH} never answered: ${error}`);
        }
      }

      const creatorsDeadline = Date.now() + CREATORS_TIMEOUT_MS;
      let snapshot: { help: Help; llms: string; blockCreators: CreatorList } | undefined;
      while (snapshot === undefined) {
        alive();
        const before = listCreators();
        if (creatorsReady(before)) {
          const help: unknown = JSON.parse(await getOverSocket(socketPath, HELP_PATH));
          checkHelp(help);
          const llmsPath = help.http.llms_txt_path;
          check(typeof llmsPath === "string", `${HELP_PATH}: no llms_txt_path`);
          const llms = await getOverSocket(socketPath, llmsPath);
          checkLlmsTxt(llms);
          const after = listCreators();
          if (settledCreators(before, after, help)) snapshot = { help, llms, blockCreators: after };
        }
        if (snapshot === undefined) {
          check(
            Date.now() < creatorsDeadline,
            `block creators not ready and unchanged after ${CREATORS_TIMEOUT_MS} ms: ${JSON.stringify(before.creators)}`,
          );
          await pause();
        }
      }
      const { help, llms, blockCreators } = snapshot;
      const version = rexApiCall(rex, env, socketPath, "server.version");
      checkServerVersion(version);

      const files = {
        "help.json": toJson(help),
        "llms.txt": llms,
        "block-creators.json": toJson(capturedCreators(blockCreators)),
        "provenance.json": toJson({ server: version }),
      };
      checkAnonymous(files, work);
      await mkdir(SPECS_DIR, { recursive: true });
      for (const [file, text] of Object.entries(files)) {
        await writeFile(join(SPECS_DIR, file), text);
      }
      console.log(
        `Done! Rex ${version.rex_version}, API revision ${version.api_revision}, ${help.methods.length} methods`,
      );
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      await stop(server);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
