import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { UserConfig } from "vite-plus";

export const generatedPackages = async (root: string): Promise<string[]> => {
  const names: string[] = [];
  for (const name of readdirSync(join(root, "packages")).sort()) {
    const config = join(root, "packages", name, "vite.config.ts");
    if (!existsSync(config)) continue;
    const module: { default: UserConfig } = await import(pathToFileURL(config).href);
    if (module.default.run?.tasks?.generate !== undefined) names.push(name);
  }
  return names;
};
