#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const lockfile = join(root, "pnpm-lock.yaml");
const marker = "pkg.alchemy.run";

const withoutPreviewEntries = (source: string) => {
  const lines = source.split("\n");
  const mainStart = lines.lastIndexOf("---");
  let section = "";
  let skipping = false;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i <= mainStart) {
      out.push(line);
      continue;
    }
    if (/^[A-Za-z]/.test(line) && line.endsWith(":")) {
      section = line.slice(0, -1);
      skipping = false;
      out.push(line);
      continue;
    }
    if (section === "importers" && /^      \S/.test(line) && line.endsWith(":")) {
      const block = [line];
      let j = i + 1;
      while (j < lines.length && lines[j]!.startsWith("        ")) {
        block.push(lines[j]!);
        j++;
      }
      if (block.some((entry) => entry.includes(marker))) {
        i = j - 1;
        continue;
      }
      out.push(...block);
      i = j - 1;
      continue;
    }
    if (section === "packages" || section === "snapshots") {
      if (/^  \S/.test(line)) skipping = line.includes(marker);
      if (!skipping) out.push(line);
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
};

const cacheDir = mkdtempSync(join(tmpdir(), "alchemy-main-"));
const installArgs = ["install", "--no-frozen-lockfile", `--config.cacheDir=${cacheDir}`];
if (process.argv.includes("--ignore-scripts")) installArgs.push("--ignore-scripts");
try {
  writeFileSync(lockfile, withoutPreviewEntries(readFileSync(lockfile, "utf8")));
  const result = spawnSync("pnpm", installArgs, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}

const urls = [
  ...new Set(
    [
      ...readFileSync(lockfile, "utf8").matchAll(/https:\/\/pkg\.alchemy\.run\/[^\s'")]+?\.tgz/g),
    ].map((match) => match[0]),
  ),
];
const failed: string[] = [];
await Promise.all(
  urls.map(async (url) => {
    const response = await fetch(url, { method: "HEAD" });
    if (!response.ok) failed.push(`${response.status} ${url}`);
  }),
);
if (failed.length > 0) {
  console.error(`Preview tarballs unavailable:\n${failed.join("\n")}`);
  process.exit(1);
}
console.log(`Verified ${urls.length} preview tarballs.`);
