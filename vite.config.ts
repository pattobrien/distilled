import { defineConfig } from "vite-plus";
import lint from "./oxlint.config.ts";

const packages = '--fail-if-no-match --filter "{packages/*}"';

export default defineConfig({
  fmt: {
    semi: true,
    singleQuote: false,
    tabWidth: 2,
    useTabs: false,
    printWidth: 100,
    endOfLine: "lf",
    trailingComma: "all",
    ternaries: true,
    sortPackageJson: true,
    insertFinalNewline: true,
    embeddedLanguageFormatting: "auto",
    sortImports: {
      newlinesBetween: false,
    },
    ignorePatterns: [
      "**/.vendor/**",
      "**/specs/**",
      // Upstream conformance suites, submoduled (see packages/core/conformance).
      "packages/core/conformance/connect/**",
      "packages/core/conformance/protobuf/**",
      // Smithy CLI output (see packages/aws/test/protocol-tests).
      "packages/aws/test/protocol-tests/model.json",
      "dist/**",
      "./submodules/**",
      "*.min.js",
      "**/lib/**",
      "**/mdx/**",
      "**/*.mdx",
      "**/*.md",
      "**/__snapshots__/**",
      "**/.svelte-kit/**",
      "**/routeTree.gen.ts",
      "**/test-results/**",
      "examples/prisma-tanstack-start/src/prisma/contract.d.ts",
      "examples/prisma-tanstack-start/src/prisma/contract.json",
      "**/fixtures/chart/templates/**",
      // Benchmark runs: slim, single-line JSON written by benches/dashboard/scripts/slim.mjs.
      "benches/dashboard/runs/**",
    ],
  },
  lint,
  run: {
    cache: { scripts: false, tasks: true },
    tasks: {
      build: {
        command: [
          `vp run ${packages} build`,
          "node scripts/bundle-lib.ts",
          "node scripts/strip-lib-docs.ts",
        ],
        cache: {
          env: ["BUNDLE_LIB_MINIFY", "DISTILLED_LAZY_MIN_BYTES"],
          untrackedEnv: [
            "BUNDLE_LIB_BATCH_BYTES",
            "MIMALLOC_PURGE_DELAY",
            "MIMALLOC_PURGE_DECOMMITS",
          ],
        },
      },
      check: {
        command: [
          "vp fmt --check",
          "vp lint",
          `vp run ${packages} check`,
          "tsrs --noEmit --noCheck false --composite false --incremental false -p tsconfig.configs.json",
          'vp run --cache --fail-if-no-match --filter "./stacks/*" --filter ./website check',
          "vp run specs:check",
          "node scripts/check-services.ts",
          "node scripts/check-config-errors.ts",
          "node scripts/validate-publish-packages.ts",
        ],
      },
      test: {
        command: [
          `vp run ${packages} test`,
          "vitest run --no-cache --no-fsModuleCache scripts/ stacks/",
          "node scripts/test.ts protobuf grpc",
        ],
        cache: false,
      },
    },
  },
});
