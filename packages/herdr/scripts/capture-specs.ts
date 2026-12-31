#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const SPECS_DIR = join(import.meta.dirname, "specs");

const herdr = process.argv[2] ?? "herdr";

const run = (...args: readonly string[]): string => {
  const result = spawnSync(herdr, args, { encoding: "utf8", maxBuffer: 1 << 26 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${herdr} ${args.join(" ")} exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout;
};

const version = /^herdr (\S+)$/m.exec(run("--version"))?.[1];
if (version === undefined) throw new Error(`${herdr} --version printed no version`);

const schema: unknown = JSON.parse(run("api", "schema", "--json"));
if (
  typeof schema !== "object" ||
  schema === null ||
  !("protocol" in schema) ||
  typeof schema.protocol !== "number" ||
  !("schema_version" in schema) ||
  typeof schema.schema_version !== "number"
) {
  throw new Error(`${herdr} api schema --json printed no protocol and schema_version`);
}

const write = (file: string, value: unknown): void =>
  writeFileSync(join(SPECS_DIR, file), `${JSON.stringify(value, null, 2)}\n`);

write("api-schema.json", schema);
write("provenance.json", {
  "api-schema.json": {
    command: "herdr api schema --json",
    version,
    protocol: schema.protocol,
    schema_version: schema.schema_version,
  },
});
console.log(`Done! herdr ${version}, protocol ${schema.protocol}`);
