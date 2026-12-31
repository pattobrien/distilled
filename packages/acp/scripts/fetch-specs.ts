#!/usr/bin/env node
/**
 * fetch-specs — the ACP schemas the spec mirror leaves out → specs/.
 *
 * `specs/spec-mirror-acp` carries the stable v1 schema only. The rest are
 * committed here as their release publishes them, and `specs/releases.json`
 * names the releases:
 *
 *   v1  specs/v1/schema.unstable.json    the release the mirror's v1 schema
 *                                        came from, so this script writes it
 *   v2  specs/v2/schema.json             a prerelease: v2 has no stable one.
 *       specs/v2/schema.unstable.json    Set it by hand to move to another
 */

import * as fs from "node:fs";
import * as path from "node:path";

const RELEASES = "https://github.com/agentclientprotocol/agent-client-protocol/releases/download";
const specs = path.resolve(import.meta.dirname, "../specs");
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(specs, file), "utf8"));

const releases: { v1: string; v2: string } = {
  v1: readJson("spec-mirror-acp/specs/release.json").tag,
  v2: readJson("releases.json").v2,
};

for (const [version, name] of [
  ["v1", "schema.unstable.json"],
  ["v2", "schema.json"],
  ["v2", "schema.unstable.json"],
] as const) {
  const url = `${RELEASES}/${releases[version]}/${name}`;
  console.log(`Fetching ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  const text = await response.text();
  const methods = Object.values<any>(JSON.parse(text).$defs ?? {}).filter((d) => d["x-method"]);
  if (methods.length === 0) throw new Error(`${url} has no x-method defs`);
  fs.mkdirSync(path.join(specs, version), { recursive: true });
  fs.writeFileSync(path.join(specs, version, name), text);
}
fs.writeFileSync(path.join(specs, "releases.json"), `${JSON.stringify(releases, null, 2)}\n`);
