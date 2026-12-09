import { sdkConfig } from "@distilled.cloud/vite-configs/pack";
import { defineConfig } from "vite-plus";

export default defineConfig(
  sdkConfig(import.meta.dirname, {
    generate:
      "node --conditions=bun scripts/generate.ts && node --conditions=bun scripts/v2/generate.ts",
  }),
);
