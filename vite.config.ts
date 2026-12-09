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
      build: `vp run ${packages} build`,
      pack: `vp run ${packages} pack`,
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
