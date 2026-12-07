import { dts } from "rolldown-plugin-dts";
import type { UserConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";

export const sdkPack = (): PackUserConfig => ({
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
  outDir: "lib",
  unbundle: true,
  fixedExtension: false,
  sourcemap: true,
  report: false,
  dts: false,
  plugins: [dts({ generator: "tsrs" })],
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
