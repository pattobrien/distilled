import { defineConfig } from "vite-plus";
import fmt from "./oxfmt.config.ts";
import lint from "./oxlint.config.ts";

const packages = '--fail-if-no-match --filter "{packages/*}"';

export default defineConfig({
  fmt,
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
