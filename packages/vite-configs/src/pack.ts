import { existsSync, globSync } from "node:fs";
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

export const buildTask = (): TaskDefinition => ({
  command: ["vp pack", "tsrs -b --emitDeclarationOnly"],
  dependsOn: [dependencyBuilds],
  cache: {
    input: [{ auto: true }, "!lib/**"],
    output: [{ auto: true }, "lib/**/*.d.ts", "lib/**/*.d.ts.map", "lib/*.tsbuildinfo"],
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
  const test = testTask(dir);
  return {
    pack: sdkPack(),
    run: {
      tasks: {
        build: buildTask(),
        check: checkTask(dir),
        ...(test === undefined ? {} : { test }),
        ...(options.generate === undefined ? {} : { generate: generateTask(options.generate) }),
      },
    },
  };
};
