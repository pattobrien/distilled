import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    cache: true,
    tasks: {
      bundle: {
        command: "node scripts/bundle-lib.ts && node scripts/strip-lib-docs.ts",
      },
    },
  },
});
