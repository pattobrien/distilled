import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    cache: true,
    tasks: {
      bundle: {
        command: "node scripts/bundle-lib.ts && node scripts/strip-lib-docs.ts",
        cache: {
          env: ["BUNDLE_LIB_MINIFY", "DISTILLED_LAZY_MIN_BYTES"],
          untrackedEnv: [
            "BUNDLE_LIB_BATCH_BYTES",
            "MIMALLOC_PURGE_DELAY",
            "MIMALLOC_PURGE_DECOMMITS",
          ],
        },
      },
    },
  },
});
