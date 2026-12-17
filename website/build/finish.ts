#!/usr/bin/env node
/**
 * Runs after `vite build`: prints what the build was made of.
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist", import.meta.url));

const pages = (await readdir(dist)).filter((f) => f.endsWith(".html"));
for (const page of pages) {
  const { size } = await stat(join(dist, page));
  console.log(`  ${page.padEnd(12)} ${(size / 1024).toFixed(1).padStart(7)} KB`);
}
