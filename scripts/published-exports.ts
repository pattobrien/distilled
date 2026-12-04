import { existsSync } from "node:fs";
import path from "node:path";

export type ExportTarget = string | null | { readonly [condition: string]: ExportTarget };
export type ExportMap = Record<string, ExportTarget>;

const sourceOf = (packageRoot: string, target: string): string | undefined => {
  if (target.startsWith("./src/")) return target;
  const match = /^\.\/lib\/(.+)\.js$/.exec(target);
  if (!match) return undefined;
  const source = `./src/${match[1]}.ts`;
  const probe = source.includes("*") ? path.dirname(source) : source;
  return existsSync(path.join(packageRoot, probe)) ? source : undefined;
};

const workspaceTarget = (packageRoot: string, target: ExportTarget): ExportTarget => {
  if (target === null || typeof target === "string") return target;
  const runtime: Array<[string, string]> = [];
  for (const [condition, value] of Object.entries(target)) {
    if (condition === "types") continue;
    if (typeof value !== "string") {
      throw new Error(`Nested export condition "${condition}" is not supported`);
    }
    const source = sourceOf(packageRoot, value);
    if (source !== undefined) runtime.push([condition, source]);
  }
  const fallback = runtime.at(-1);
  if (!fallback) return target;
  return {
    ...(target.types === undefined ? {} : { types: target.types }),
    ...Object.fromEntries(runtime.slice(0, -1).filter(([, source]) => source !== fallback[1])),
    [fallback[0]]: fallback[1],
  };
};

export const workspaceExports = (packageRoot: string, published: ExportMap): ExportMap =>
  Object.fromEntries(
    Object.entries(published).map(([key, target]) => [key, workspaceTarget(packageRoot, target)]),
  );

interface Manifest {
  exports?: ExportMap;
  publishConfig?: { exports?: ExportMap };
}

export const publishedExports = (pkg: Manifest): ExportMap | undefined =>
  pkg.publishConfig?.exports ?? pkg.exports;

export const setPublishedExports = (packageRoot: string, pkg: Manifest, published: ExportMap) => {
  pkg.publishConfig = { ...pkg.publishConfig, exports: published };
  pkg.exports = workspaceExports(packageRoot, published);
};
