import path from "node:path";
import { dts } from "rolldown-plugin-dts";
import type { UserConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";
import { type ExportMap, workspaceExports } from "./published-exports.ts";

export const sdkPack = (): PackUserConfig => ({
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
  outDir: "lib",
  unbundle: true,
  fixedExtension: false,
  sourcemap: true,
  report: false,
  dts: false,
  plugins: [dts({ generator: "tsrs" })],
  exports: {
    devExports: true,
    inlinedDependencies: false,
    customExports: (_generated, { isPublish, pkg }) => {
      const published = pkg.publishConfig?.exports as ExportMap | undefined;
      if (!published) {
        throw new Error(
          `${pkg.name}: publishConfig.exports holds the published map and is missing`,
        );
      }
      return isPublish ? published : workspaceExports(path.dirname(pkg.packageJsonPath), published);
    },
  },
});

export const generateTask = (command: string) => ({
  command,
  cache: {
    input: [{ auto: true }, "!src/services/**", "!src/unstable-services/**"],
    output: [{ auto: true }, "src/services/**", "src/unstable-services/**"],
  },
});

export const sdkConfig = (options: { readonly generate?: string } = {}): UserConfig => ({
  pack: sdkPack(),
  ...(options.generate === undefined
    ? {}
    : { run: { tasks: { generate: generateTask(options.generate) } } }),
});
