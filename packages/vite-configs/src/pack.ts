import type { UserConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";

type TaskDefinition = NonNullable<NonNullable<UserConfig["run"]>["tasks"]>[string];

export const sdkPack = (): PackUserConfig => ({
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
  outDir: "lib",
  unbundle: true,
  fixedExtension: false,
  sourcemap: true,
  report: false,
  dts: false,
});

export const buildTask = (): TaskDefinition => ({
  command: ["vp pack", "tsrs -b --emitDeclarationOnly"],
  dependsOn: [{ task: "build", from: ["dependencies", "devDependencies", "peerDependencies"] }],
  cache: {
    input: [{ auto: true }, "!lib/**"],
    output: [{ auto: true }, "lib/**/*.d.ts", "lib/**/*.d.ts.map", "lib/*.tsbuildinfo"],
  },
});

export const generateTask = (command: string): TaskDefinition => ({
  command,
  cache: {
    env: ["DISTILLED_SPECS_LOCAL", "DISTILLED_SKIP_PATCHES"],
    input: [{ auto: true }, "!src/services/**", "!src/unstable-services/**"],
    output: [{ auto: true }, "src/services/**", "src/unstable-services/**"],
  },
});

export const sdkConfig = (options: { readonly generate?: string } = {}): UserConfig => ({
  pack: sdkPack(),
  run: {
    tasks: {
      build: buildTask(),
      ...(options.generate === undefined ? {} : { generate: generateTask(options.generate) }),
    },
  },
});
