import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import type { UserConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";

type TaskDefinition = NonNullable<NonNullable<UserConfig["run"]>["tasks"]>[string];
type Task = Exclude<TaskDefinition, string | ReadonlyArray<string>>;
type TaskDependency = NonNullable<Task["dependsOn"]>[number];

export const dependencyBuilds: TaskDependency = {
  task: "build",
  from: ["dependencies", "devDependencies", "peerDependencies"],
};

export const sdkPack = (): PackUserConfig => ({
  entry: ["src/**/*.ts", "!src/**/*.d.ts"],
  outDir: "lib",
  unbundle: true,
  fixedExtension: false,
  sourcemap: true,
  report: false,
  dts: false,
});

const declarations = "tsrs -b --emitDeclarationOnly";

export const buildTask = (bundled: boolean): TaskDefinition => ({
  command: bundled ? declarations : ["vp pack", declarations],
  dependsOn: [dependencyBuilds],
  cache: {
    input: [{ auto: true }, "!lib/**"],
    output: [{ auto: true }, "lib/**/*.d.ts", "lib/**/*.d.ts.map", "lib/*.tsbuildinfo"],
  },
});

const CORE = "@distilled.cloud/core";
const DEV = "@distilled.cloud/dev";

export const packTask = (dir: string, name: string): TaskDefinition => ({
  command: `node ../../scripts/bundle-lib.ts --only packages/${path.basename(dir)}`,
  dependsOn: [
    "build",
    ...(name === CORE ? [] : [`${CORE}#pack`]),
    { task: "pack", from: ["dependencies"] },
  ],
  cache: {
    env: ["BUNDLE_LIB_MINIFY", "DISTILLED_LAZY_MIN_BYTES"],
    untrackedEnv: ["BUNDLE_LIB_BATCH_BYTES", "MIMALLOC_PURGE_DELAY", "MIMALLOC_PURGE_DECOMMITS"],
  },
});

const typecheck = (project: string) =>
  `tsrs --noEmit --noCheck false --composite false --incremental false -p ${project}`;

export const checkTask = (dir: string): TaskDefinition => {
  const has = (project: string) => existsSync(path.join(dir, project));
  return {
    command: [
      typecheck("tsconfig.json"),
      ...(has("tsconfig.scripts.json") ? ["tsrs --noCheck false -p tsconfig.scripts.json"] : []),
      ...(has("tsconfig.test.json") ? [typecheck("tsconfig.test.json")] : []),
    ],
    dependsOn: ["build", dependencyBuilds],
  };
};

export const testTask = (dir: string): TaskDefinition | undefined => {
  const tests = globSync("{src,test,scripts}/**/*.test.ts", { cwd: dir });
  if (tests.length === 0) return undefined;
  return {
    command: `vitest run --root ../.. --no-cache --no-fsModuleCache packages/${path.basename(dir)}/`,
    cache: {
      input: [
        { auto: true },
        { pattern: ".node-version", base: "workspace" },
        { pattern: "!packages/aws/test/protocol-tests/.generated/**", base: "workspace" },
      ],
    },
  };
};

export const generateTask = (command: string): TaskDefinition => ({
  command,
  cache: {
    env: ["DISTILLED_SPECS_LOCAL", "DISTILLED_SKIP_PATCHES"],
    input: [{ auto: true }, "!src/services/**", "!src/unstable-services/**"],
    output: [{ auto: true }, "src/services/**", "src/unstable-services/**"],
  },
});

export const sdkConfig = (
  dir: string,
  options: { readonly generate?: string } = {},
): UserConfig => {
  // oxlint-disable-next-line distilled/no-unguarded-throwing-builtin -- runs while vp loads a package's vite.config.ts, never in an SDK: a package.json that is not JSON stops the task there
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const bundled = manifest.private !== true && manifest.name !== DEV;
  const test = testTask(dir);
  return {
    ...(bundled ? {} : { pack: sdkPack() }),
    run: {
      tasks: {
        build: buildTask(bundled),
        check: checkTask(dir),
        ...(bundled ? { pack: packTask(dir, manifest.name) } : {}),
        ...(test === undefined ? {} : { test }),
        ...(options.generate === undefined ? {} : { generate: generateTask(options.generate) }),
      },
    },
  };
};
