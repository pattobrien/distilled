#!/usr/bin/env node
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHANNEL = "stable";
const RELEASE_URL = `https://blob.superlogical.com/api/releases/rex/${CHANNEL}`;
const PLATFORM = "linux_amd64";
const SPECS_DIR = "../specs";
const HELP_PATH = "/api/help";
const READY_TIMEOUT_MS = 30_000;
const CREATORS_TIMEOUT_MS = 60_000;
const POLL_MS = 250;
const REQUEST_TIMEOUT_MS = 10_000;
const CLI_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;
const FETCH_TIMEOUT_MS = 300_000;

type Json = Record<string, unknown>;
type Help = Json & { http: Json; methods: Json[]; block_types: unknown[] };
type CreatorList = Json & { creators: Json[] };

interface Artifact {
  filename: string;
  size: number;
  sha256: string;
  downloadUrl: string;
}

interface Release {
  version: string;
  commit: string;
  artifact: Artifact;
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isNamedList = (value: unknown): value is Json[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => isObject(item) && typeof item.name === "string");

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function parseRelease(body: unknown): Release {
  check(isObject(body), `${RELEASE_URL}: not a JSON object`);
  check(
    body.schemaVersion === 1 && body.product === "rex" && body.channel === CHANNEL,
    `${RELEASE_URL}: not a schemaVersion 1 rex ${CHANNEL} release`,
  );
  const { version, commit, artifacts } = body;
  check(typeof version === "string" && version !== "", `${RELEASE_URL}: no version`);
  check(typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit), `${RELEASE_URL}: no commit`);
  check(Array.isArray(artifacts), `${RELEASE_URL}: no artifacts`);
  const matches = artifacts.filter(
    (artifact): artifact is Json =>
      isObject(artifact) &&
      artifact.os === "linux" &&
      artifact.arch === "amd64" &&
      artifact.libc === undefined &&
      typeof artifact.filename === "string" &&
      artifact.filename.endsWith(".tar.gz"),
  );
  check(matches.length === 1, `${RELEASE_URL}: ${matches.length} linux amd64 glibc tarballs`);
  const { filename, size, sha256, downloadUrl } = matches[0]!;
  check(
    typeof filename === "string" &&
      typeof size === "number" &&
      typeof sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(sha256) &&
      typeof downloadUrl === "string",
    `${RELEASE_URL}: malformed artifact ${String(filename)}`,
  );
  return { version, commit, artifact: { filename, size, sha256, downloadUrl } };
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

const mirroredCreators = (list: CreatorList) => ({
  ...without(list, "generation"),
  creators: list.creators.map((creator) => without(creator, "host_id")),
});

function checkServerVersion(result: unknown, release: Release): asserts result is Json {
  check(isObject(result), "server.version: not a JSON object");
  check(
    result.rex_version === release.version && result.commit === release.commit,
    `server.version: ${String(result.rex_version)} ${String(result.commit)} is not release ${release.version} ${release.commit}`,
  );
  check(result.platform === PLATFORM, `server.version: platform ${String(result.platform)}`);
  check(typeof result.api_revision === "number", "server.version: no api_revision");
}

const toJson = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

const fetchOk = async (url: string) => {
  console.log(`Fetching ${url}...`);
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }
  return response;
};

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

const rexApiCall = (rex: string, socketPath: string, method: string): unknown => {
  const args = ["api", "call", "--server", `unix://${socketPath}`, "--autostart=false", method];
  const result = spawnSync(rex, args, { encoding: "utf8", timeout: CLI_TIMEOUT_MS });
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

async function extractRex(release: Release, work: string): Promise<string> {
  const { artifact } = release;
  const bytes = new Uint8Array(await (await fetchOk(artifact.downloadUrl)).arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  check(bytes.byteLength === artifact.size, `${artifact.filename}: ${bytes.byteLength} bytes`);
  check(sha256 === artifact.sha256, `${artifact.filename}: sha256 ${sha256}`);
  const archive = join(work, "rex.tar.gz");
  const root = join(work, "release");
  await writeFile(archive, bytes);
  await mkdir(root);
  const tar = spawnSync("tar", ["-xzf", archive, "-C", root], { encoding: "utf8" });
  if (tar.error) throw tar.error;
  check(tar.status === 0, `tar exited ${tar.status}: ${tar.stderr}`);
  const binaries = (await readdir(root, { recursive: true, withFileTypes: true })).filter(
    (entry) => entry.isFile() && entry.name === "rex",
  );
  check(binaries.length === 1, `${artifact.filename}: ${binaries.length} rex binaries`);
  return join(binaries[0]!.parentPath, "rex");
}

async function main() {
  check(
    process.platform === "linux" && process.arch === "x64",
    `the ${PLATFORM} server needs a linux x64 host, not ${process.platform} ${process.arch}`,
  );
  const release = parseRelease(await (await fetchOk(RELEASE_URL)).json());
  const work = await mkdtemp(join(tmpdir(), "rex-spec-"));
  try {
    const rex = await extractRex(release, work);
    const socketPath = join(work, "rex.sock");
    const config = join(work, "init.lua");
    await writeFile(config, "");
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
      { stdio: ["ignore", "inherit", "inherit"] },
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
      const list = rexApiCall(rex, socketPath, "block_creator.list");
      checkBlockCreators(list);
      return list;
    };
    try {
      const deadline = Date.now() + READY_TIMEOUT_MS;
      for (let answered = false; !answered;) {
        alive();
        try {
          await getOverSocket(socketPath, HELP_PATH);
          answered = true;
        } catch (error) {
          if (Date.now() > deadline) throw new Error(`${HELP_PATH} never answered: ${error}`);
          await pause();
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
      const version = rexApiCall(rex, socketPath, "server.version");
      checkServerVersion(version, release);

      const provenance = {
        channel: CHANNEL,
        release: { version: release.version, commit: release.commit },
        artifact: { filename: release.artifact.filename, sha256: release.artifact.sha256 },
        server: version,
      };
      await mkdir(SPECS_DIR, { recursive: true });
      await writeFile(`${SPECS_DIR}/help.json`, toJson(help));
      await writeFile(`${SPECS_DIR}/llms.txt`, llms);
      await writeFile(`${SPECS_DIR}/block-creators.json`, toJson(mirroredCreators(blockCreators)));
      await writeFile(`${SPECS_DIR}/provenance.json`, toJson(provenance));
      console.log(
        `Done! Rex ${release.version}, API revision ${version.api_revision}, ${help.methods.length} methods`,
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
